// Host shim for PPSSPP's libretro core in the browser.
//
// Implements every libretro callback in C, so nothing crosses into JavaScript per sample or per
// button: input reads a small array the page writes, audio goes into a ring buffer an AudioWorklet
// reads through shared memory, settings come from a table the page fills. The page (core/runtime.js)
// calls the exported host_* functions on its main thread, once per animation frame for host_run().
//
// Threads: retro_run() runs on the page's main thread and replays the GL commands PPSSPP's
// emulation thread (started by the core for its GL backend) recorded, into the canvas's WebGL2
// context. It must never block; patches/ppsspp-wasm.patch makes GLRenderManager::ThreadFrame()
// return instead of waiting.

#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten.h>
#include <emscripten/html5.h>
#include <emscripten/html5_webgl.h>
#include <emscripten/wasmfs.h>
#include <pthread.h>

#include "libretro.h"

// ---- State the page reads --------------------------------------------------------------------

enum { HOST_IDLE = 0, HOST_LOADED = 1, HOST_SHUTDOWN = 2, HOST_FAILED = 3 };

static int g_state = HOST_IDLE;
static bool g_initialized = false;
static struct retro_hw_render_callback g_hw;
static bool g_hw_ok = false;
static EMSCRIPTEN_WEBGL_CONTEXT_HANDLE g_gl = 0;
static unsigned g_width = 480, g_height = 272;   // size the core renders at (canvas drawing buffer)
static float g_aspect = 480.0f / 272.0f;
static double g_fps = 59.94, g_sample_rate = 44100.0;
static uint32_t g_frames_presented = 0, g_runs = 0;
static double g_run_ms = 0, g_run_max_ms = 0;   // time in retro_run on the page's thread
static char g_message[512];
static uint32_t g_message_serial = 0;
static char g_game_path[1024];

// ---- Input -------------------------------------------------------------------------------------
// The page writes this array every frame: [0..15] joypad buttons (RETRO_DEVICE_ID_JOYPAD_*, 0 or 1),
// [16..19] left X, left Y, right X, right Y (-32768..32767).

static int16_t g_input[20];

static void input_poll(void) {}

static int16_t input_state(unsigned port, unsigned device, unsigned index, unsigned id) {
	if (port != 0) return 0;
	switch (device & RETRO_DEVICE_MASK) {
	case RETRO_DEVICE_JOYPAD:
		if (id == RETRO_DEVICE_ID_JOYPAD_MASK) {
			int16_t mask = 0;
			for (int i = 0; i < 16; i++)
				if (g_input[i]) mask |= (int16_t)(1 << i);
			return mask;
		}
		return id < 16 ? g_input[id] : 0;
	case RETRO_DEVICE_ANALOG:
		if (index <= RETRO_DEVICE_INDEX_ANALOG_RIGHT && id <= RETRO_DEVICE_ID_ANALOG_Y)
			return g_input[16 + index * 2 + id];
		return 0;
	default:
		return 0;
	}
}

// ---- Audio -------------------------------------------------------------------------------------
// Same ring layout as the Classic build, so public/audio-worklet.js reads it unchanged:
// uint32 write, uint32 read, uint32 underruns, uint32 frames, then frames * 2 int16 samples.

static uint32_t *g_ring = NULL;
static int16_t *g_ring_samples = NULL;
static uint32_t g_ring_mask = 0;
static uint32_t g_audio_dropped = 0;

static size_t audio_batch(const int16_t *data, size_t frames) {
	if (!g_ring) return frames;
	uint32_t size = g_ring_mask + 1;
	uint32_t write = __atomic_load_n(&g_ring[0], __ATOMIC_ACQUIRE);
	uint32_t read = __atomic_load_n(&g_ring[1], __ATOMIC_ACQUIRE);
	uint32_t free_frames = size - (write - read);
	size_t n = frames < free_frames ? frames : free_frames;
	for (size_t i = 0; i < n; i++) {
		uint32_t slot = ((write + (uint32_t)i) & g_ring_mask) * 2;
		g_ring_samples[slot] = data[i * 2];
		g_ring_samples[slot + 1] = data[i * 2 + 1];
	}
	__atomic_store_n(&g_ring[0], write + (uint32_t)n, __ATOMIC_RELEASE);
	g_audio_dropped += (uint32_t)(frames - n);
	return frames;
}

static void audio_sample(int16_t left, int16_t right) {
	int16_t pair[2] = { left, right };
	audio_batch(pair, 1);
}

// ---- Video -------------------------------------------------------------------------------------

static void video_refresh(const void *data, unsigned width, unsigned height, size_t pitch) {
	(void)pitch;
	if (data) g_frames_presented++;   // RETRO_HW_FRAME_BUFFER_VALID or a duplicate (NULL)
	if (width && height) { g_width = width; g_height = height; }
}

static uintptr_t hw_get_current_framebuffer(void) { return 0; }   // the canvas

static retro_proc_address_t hw_get_proc_address(const char *sym) {
	return (retro_proc_address_t)emscripten_webgl_get_proc_address(sym);
}

// ---- Settings (core options) -------------------------------------------------------------------
// Keys and values the page set, plus each option's default from the core's own definitions.

#define MAX_OPTIONS 160
struct option { char key[64]; char value[64]; char def[64]; bool from_page; bool hidden; };
static struct option g_options[MAX_OPTIONS];
static int g_option_count = 0;
static bool g_options_changed = false;
static const struct retro_core_option_v2_definition *g_option_defs = NULL;

static struct option *find_option(const char *key, bool create) {
	for (int i = 0; i < g_option_count; i++)
		if (!strcmp(g_options[i].key, key)) return &g_options[i];
	if (!create || g_option_count >= MAX_OPTIONS) return NULL;
	struct option *o = &g_options[g_option_count++];
	memset(o, 0, sizeof(*o));
	snprintf(o->key, sizeof(o->key), "%s", key);
	return o;
}

static void take_option_defs(const struct retro_core_option_v2_definition *defs) {
	g_option_defs = defs;
	for (; defs && defs->key; defs++) {
		struct option *o = find_option(defs->key, true);
		if (!o) break;
		snprintf(o->def, sizeof(o->def), "%s", defs->default_value ? defs->default_value : "");
		if (!o->from_page) snprintf(o->value, sizeof(o->value), "%s", o->def);
	}
}

// ---- Logging and messages ----------------------------------------------------------------------

static void log_printf(enum retro_log_level level, const char *fmt, ...) {
	if (level == RETRO_LOG_DEBUG) return;
	char buf[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);
	size_t n = strlen(buf);
	while (n && (buf[n - 1] == '\n' || buf[n - 1] == '\r')) buf[--n] = 0;
	if (level >= RETRO_LOG_WARN) fprintf(stderr, "[core] %s\n", buf);
	else printf("[core] %s\n", buf);
}

static void set_message(const char *text) {
	snprintf(g_message, sizeof(g_message), "%s", text ? text : "");
	g_message_serial++;
	printf("[core message] %s\n", g_message);
}

// ---- Environment -------------------------------------------------------------------------------

static bool environment(unsigned cmd, void *data) {
	switch (cmd & ~RETRO_ENVIRONMENT_EXPERIMENTAL) {
	case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
		((struct retro_log_callback *)data)->log = log_printf;
		return true;
	case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
		return *(enum retro_pixel_format *)data == RETRO_PIXEL_FORMAT_XRGB8888;
	case RETRO_ENVIRONMENT_GET_PREFERRED_HW_RENDER:
		*(unsigned *)data = RETRO_HW_CONTEXT_OPENGLES3;
		return true;
	case RETRO_ENVIRONMENT_SET_HW_RENDER: {
		struct retro_hw_render_callback *hw = data;
		// The core asks for GLES 2 or 3; the page always gives it a WebGL2 (GLES 3.0) context.
		if (hw->context_type != RETRO_HW_CONTEXT_OPENGLES2 && hw->context_type != RETRO_HW_CONTEXT_OPENGLES3 &&
		    hw->context_type != RETRO_HW_CONTEXT_OPENGLES_VERSION)
			return false;
		hw->get_current_framebuffer = hw_get_current_framebuffer;
		hw->get_proc_address = hw_get_proc_address;
		g_hw = *hw;
		g_hw_ok = true;
		return true;
	}
	case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
		*(const char **)data = "/system";   // PPSSPP's assets are preloaded at /system/PPSSPP
		return true;
	case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
		*(const char **)data = "/opfs/memstick";   // the memory stick: PSP/SAVEDATA, PSP/SYSTEM, ...
		return true;
	case RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION:
		*(unsigned *)data = 2;
		return true;
	case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2:
		take_option_defs(((const struct retro_core_options_v2 *)data)->definitions);
		return true;
	case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2_INTL:
		take_option_defs(((const struct retro_core_options_v2_intl *)data)->us->definitions);
		return true;
	case RETRO_ENVIRONMENT_GET_VARIABLE: {
		struct retro_variable *var = data;
		struct option *o = var->key ? find_option(var->key, false) : NULL;
		var->value = o && o->value[0] ? o->value : NULL;
		return var->value != NULL;
	}
	case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
		*(bool *)data = g_options_changed;
		g_options_changed = false;
		return true;
	case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_DISPLAY: {
		// The core hides options that don't apply (Vulkan-only ones on GL, for example).
		const struct retro_core_option_display *d = data;
		struct option *o = d && d->key ? find_option(d->key, true) : NULL;
		if (o) o->hidden = !d->visible;
		return true;
	}
	case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_UPDATE_DISPLAY_CALLBACK:
	case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
	case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
	case RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME:
	case RETRO_ENVIRONMENT_SET_PERFORMANCE_LEVEL:
	case RETRO_ENVIRONMENT_SET_SERIALIZATION_QUIRKS:
		return true;
	case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
	case RETRO_ENVIRONMENT_GET_CAN_DUPE:
		if (data) *(bool *)data = true;
		return true;
	case RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION:
		*(unsigned *)data = 1;
		return true;
	case RETRO_ENVIRONMENT_SET_MESSAGE:
		set_message(((const struct retro_message *)data)->msg);
		return true;
	case RETRO_ENVIRONMENT_SET_MESSAGE_EXT:
		set_message(((const struct retro_message_ext *)data)->msg);
		return true;
	case RETRO_ENVIRONMENT_SET_GEOMETRY: {
		const struct retro_game_geometry *g = data;
		g_width = g->base_width; g_height = g->base_height;
		if (g->aspect_ratio > 0) g_aspect = g->aspect_ratio;
		return true;
	}
	case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO: {
		const struct retro_system_av_info *av = data;
		g_width = av->geometry.base_width; g_height = av->geometry.base_height;
		if (av->geometry.aspect_ratio > 0) g_aspect = av->geometry.aspect_ratio;
		g_fps = av->timing.fps; g_sample_rate = av->timing.sample_rate;
		return true;
	}
	case RETRO_ENVIRONMENT_SHUTDOWN:
		g_state = HOST_SHUTDOWN;
		return true;
	default:
		// Everything else (VFS, rumble, sensors, LEDs, username, language, ...) is unsupported, so the
		// core falls back to its defaults: plain file I/O through WASMFS, English, no rumble.
		return false;
	}
}

// ---- Browser storage ---------------------------------------------------------------------------
// The browser's Origin Private File System is mounted at /opfs. Creating the backend waits on a
// worker, which the main thread must not do, so it runs on its own thread and the page polls.

static volatile int g_opfs_state = 0;   // 0 pending, 1 mounted, -1 failed

static void *mount_opfs_thread(void *arg) {
	(void)arg;
	backend_t backend = wasmfs_create_opfs_backend();
	int result = backend ? wasmfs_create_directory("/opfs", 0777, backend) : -1;
	g_opfs_state = result == 0 ? 1 : -1;
	return NULL;
}

EMSCRIPTEN_KEEPALIVE void host_mount_storage(void) {
	pthread_t t;
	if (pthread_create(&t, NULL, mount_opfs_thread, NULL) != 0) { g_opfs_state = -1; return; }
	pthread_detach(t);
}

EMSCRIPTEN_KEEPALIVE int host_storage_state(void) { return g_opfs_state; }

// ---- Exported API for core/runtime.js ----------------------------------------------------------

EMSCRIPTEN_KEEPALIVE int16_t *host_input(void) { return g_input; }

// Allocates the audio ring (frames must be a power of two) and returns its address.
EMSCRIPTEN_KEEPALIVE uint32_t *host_audio_ring(uint32_t frames) {
	if (!g_ring) {
		g_ring = calloc(1, 16 + (size_t)frames * 4);
		g_ring[3] = frames;
		g_ring_samples = (int16_t *)(g_ring + 4);
		g_ring_mask = frames - 1;
	}
	return g_ring;
}

EMSCRIPTEN_KEEPALIVE void host_set_option(const char *key, const char *value) {
	struct option *o = find_option(key, true);
	if (!o) return;
	if (strcmp(o->value, value)) g_options_changed = true;
	snprintf(o->value, sizeof(o->value), "%s", value);
	o->from_page = true;
}

// The core's settings as JSON for the page's settings screen (valid until the next call):
// [{key, label, info, category, default, value, hidden, values: [[value, label], ...]}, ...]
static char g_options_json[160 * 1024];
static int g_json_n;

static void json_put(const char *fmt, const char *str) {
	int cap = (int)sizeof(g_options_json);
	if (g_json_n >= cap) return;
	if (!str) { g_json_n += snprintf(g_options_json + g_json_n, cap - g_json_n, "%s", fmt); return; }
	// fmt is literal text written before the string, which is written quoted and escaped.
	g_json_n += snprintf(g_options_json + g_json_n, cap - g_json_n, "%s\"", fmt);
	for (const char *c = str; *c && g_json_n < cap - 8; c++) {
		unsigned char ch = (unsigned char)*c;
		if (ch == '"' || ch == '\\') { g_options_json[g_json_n++] = '\\'; g_options_json[g_json_n++] = ch; }
		else if (ch < 0x20) g_json_n += snprintf(g_options_json + g_json_n, cap - g_json_n, "\\u%04x", ch);
		else g_options_json[g_json_n++] = ch;
	}
	if (g_json_n < cap - 1) g_options_json[g_json_n++] = '"';
	g_options_json[g_json_n < cap ? g_json_n : cap - 1] = 0;
}

EMSCRIPTEN_KEEPALIVE const char *host_options_json(void) {
	g_json_n = 0;
	json_put("[", NULL);
	bool first = true;
	for (const struct retro_core_option_v2_definition *d = g_option_defs; d && d->key; d++) {
		struct option *o = find_option(d->key, false);
		json_put(first ? "{\"key\":" : ",{\"key\":", d->key);
		json_put(",\"label\":", d->desc_categorized ? d->desc_categorized : d->desc ? d->desc : d->key);
		json_put(",\"info\":", d->info_categorized ? d->info_categorized : d->info ? d->info : "");
		json_put(",\"category\":", d->category_key ? d->category_key : "");
		json_put(",\"default\":", d->default_value ? d->default_value : "");
		json_put(",\"value\":", o ? o->value : "");
		json_put(o && o->hidden ? ",\"hidden\":true,\"values\":[" : ",\"hidden\":false,\"values\":[", NULL);
		for (int i = 0; i < RETRO_NUM_CORE_OPTION_VALUES_MAX && d->values[i].value; i++) {
			json_put(i ? ",[" : "[", d->values[i].value);
			json_put(",", d->values[i].label ? d->values[i].label : d->values[i].value);
			json_put("]", NULL);
		}
		json_put("]}", NULL);
		first = false;
	}
	json_put("]", NULL);
	return g_json_n < (int)sizeof(g_options_json) - 1 ? g_options_json : "[]";
}

// ---- Save states -------------------------------------------------------------------------------
// Called from the page between frames, on its main thread. retro_serialize_size() and
// retro_serialize() park the emulation thread at a frame boundary first, replaying any GL work it
// queued meanwhile, so they don't wait on the page.

static uint8_t *g_state_buf = NULL;
static size_t g_state_cap = 0;

// Saves a state into a buffer the host owns; returns its size (0 on failure). host_state_buffer()
// gives its address, valid until the next save.
EMSCRIPTEN_KEEPALIVE size_t host_save_state(void) {
	if (g_state != HOST_LOADED) return 0;
	size_t size = retro_serialize_size();
	if (!size) return 0;
	if (size > g_state_cap) {
		uint8_t *b = realloc(g_state_buf, size);
		if (!b) return 0;
		g_state_buf = b;
		g_state_cap = size;
	}
	memset(g_state_buf, 0, size);   // the size is rounded up; zeros compress to nothing
	return retro_serialize(g_state_buf, size) ? size : 0;
}

EMSCRIPTEN_KEEPALIVE uint8_t *host_state_buffer(void) { return g_state_buf; }

EMSCRIPTEN_KEEPALIVE int host_load_state(const void *data, size_t size) {
	if (g_state != HOST_LOADED) return 0;
	return retro_unserialize(data, size) ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE void *host_alloc(size_t size) { return malloc(size); }
EMSCRIPTEN_KEEPALIVE void host_free(void *p) { free(p); }

// Creates the WebGL2 context on #canvas and starts the game at `path` (a file under /opfs).
// Returns 1 on success. The canvas's drawing buffer is set to the size the core renders at.
EMSCRIPTEN_KEEPALIVE int host_load(const char *path) {
	if (g_state == HOST_LOADED) return 0;
	snprintf(g_game_path, sizeof(g_game_path), "%s", path);

	if (!g_initialized) {
		retro_set_environment(environment);
		retro_set_video_refresh(video_refresh);
		retro_set_audio_sample(audio_sample);
		retro_set_audio_sample_batch(audio_batch);
		retro_set_input_poll(input_poll);
		retro_set_input_state(input_state);
		retro_init();
		g_initialized = true;
	}

	if (!g_gl) {
		EmscriptenWebGLContextAttributes attrs;
		emscripten_webgl_init_context_attributes(&attrs);
		attrs.majorVersion = 2;
		attrs.minorVersion = 0;
		attrs.alpha = false;   // an opaque canvas: PPSSPP leaves the backbuffer's alpha at 0
		attrs.depth = true;
		attrs.stencil = true;
		attrs.antialias = false;
		attrs.premultipliedAlpha = false;
		attrs.preserveDrawingBuffer = false;
		attrs.powerPreference = EM_WEBGL_POWER_PREFERENCE_HIGH_PERFORMANCE;
		g_gl = emscripten_webgl_create_context("#canvas", &attrs);
		if (g_gl <= 0) { fprintf(stderr, "[host] Could not create a WebGL2 context\n"); g_state = HOST_FAILED; return 0; }
	}
	emscripten_webgl_make_context_current(g_gl);

	struct retro_game_info info = { g_game_path, NULL, 0, NULL };
	g_hw_ok = false;
	if (!retro_load_game(&info)) { fprintf(stderr, "[host] retro_load_game failed for %s\n", path); g_state = HOST_FAILED; return 0; }
	if (!g_hw_ok) { fprintf(stderr, "[host] The core did not ask for a GL context\n"); g_state = HOST_FAILED; return 0; }

	struct retro_system_av_info av;
	retro_get_system_av_info(&av);
	g_width = av.geometry.base_width; g_height = av.geometry.base_height;
	g_aspect = av.geometry.aspect_ratio > 0 ? av.geometry.aspect_ratio : (float)g_width / g_height;
	g_fps = av.timing.fps; g_sample_rate = av.timing.sample_rate;
	emscripten_set_canvas_element_size("#canvas", (int)g_width, (int)g_height);

	if (g_hw.context_reset) g_hw.context_reset();
	g_state = HOST_LOADED;
	return 1;
}

// One frame: input, GL replay into the canvas, audio hand-off. Called once per animation frame.
EMSCRIPTEN_KEEPALIVE void host_run(void) {
	if (g_state != HOST_LOADED) return;
	g_runs++;
	double t0 = emscripten_get_now();
	retro_run();
	double ms = emscripten_get_now() - t0;
	g_run_ms += ms;
	if (ms > g_run_max_ms) g_run_max_ms = ms;
}

EMSCRIPTEN_KEEPALIVE int host_state(void) { return g_state; }
EMSCRIPTEN_KEEPALIVE unsigned host_width(void) { return g_width; }
EMSCRIPTEN_KEEPALIVE unsigned host_height(void) { return g_height; }
EMSCRIPTEN_KEEPALIVE float host_aspect(void) { return g_aspect; }
EMSCRIPTEN_KEEPALIVE double host_fps(void) { return g_fps; }
EMSCRIPTEN_KEEPALIVE double host_sample_rate(void) { return g_sample_rate; }
EMSCRIPTEN_KEEPALIVE uint32_t host_frames_presented(void) { return g_frames_presented; }
EMSCRIPTEN_KEEPALIVE uint32_t host_runs(void) { return g_runs; }
// Milliseconds spent in retro_run since start, and the longest single call (reset by reading).
EMSCRIPTEN_KEEPALIVE double host_run_ms(void) { return g_run_ms; }
EMSCRIPTEN_KEEPALIVE double host_run_max_ms(void) { double m = g_run_max_ms; g_run_max_ms = 0; return m; }
EMSCRIPTEN_KEEPALIVE uint32_t host_audio_dropped(void) { return g_audio_dropped; }
EMSCRIPTEN_KEEPALIVE uint32_t host_message_serial(void) { return g_message_serial; }
EMSCRIPTEN_KEEPALIVE const char *host_message(void) { return g_message; }

int main(void) {
	// Nothing to do until the page calls host_mount_storage() and host_load().
	return 0;
}
