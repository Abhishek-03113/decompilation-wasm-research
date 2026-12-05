// Home: the "Continue" card (last game played, on either page), counts for the Library and your
// own games, and the multiplayer lobby.
'use strict'
;(function () {
  const $ = (id) => document.getElementById(id)
  const stat = (id, text, on) => { const s = $(id); if (s) s.innerHTML = `<span class="dot${on ? ' on' : ''}"></span>${text}` }
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

  // Continue where you left off.
  try {
    const last = JSON.parse(localStorage.getItem('ppsspp-continue') || 'null')
    if (last && last.title && /^\/(library|ppsspp)\/$/.test(last.where)) {
      $('hero-eyebrow').textContent = 'Continue playing'
      $('hero-title').textContent = last.title
      $('hero-text').textContent = (last.where === '/library/' ? 'From the server library' : 'From your games') +
        (last.discId ? ' · ' + last.discId.replace(/^([A-Z]{4})(\d+)$/, '$1-$2') : '') + '. Pick up where you left off: your saves are in this browser.'
      const play = $('hero-play')
      play.href = last.where + (last.boot ? '?boot=' + encodeURIComponent(last.boot) : '')
      play.querySelector('span').textContent = 'Resume'
      if (last.icon) {
        $('hero-art').style.backgroundImage = `url(${last.icon})`
        $('hero-art').textContent = ''
        $('hero-bg').style.backgroundImage = `url(${last.icon})`
      }
    }
  } catch {}

  // Games in this browser.
  if (navigator.storage && navigator.storage.getDirectory) {
    navigator.storage.getDirectory().then(async (root) => {
      let n = 0, synced = 0
      try { for await (const [name] of (await root.getDirectoryHandle('uploads')).entries()) if (/\.(iso|cso|chd|pbp)$/i.test(name)) n++ } catch {}
      try { for await (const [name] of (await (await root.getDirectoryHandle('memstick')).getDirectoryHandle('ISO')).entries()) if (/\.(iso|cso|chd)$/i.test(name)) synced++ } catch {}
      stat('stat-uploads', n ? plural(n, 'game') + ' added' : 'Nothing added yet', n > 0)
      stat('stat-library', synced ? plural(synced, 'game') + ' downloaded' : 'Open to download', synced > 0)
    }).catch(() => {})
  }

  Net.mountPanel($('mp'), {
    onStatus: (st) => {
      if (!st) stat('stat-online', 'Lobby offline', false)
      else if (st.players === null) stat('stat-online', 'Connected', true)
      else stat('stat-online', st.players ? plural(st.players, 'player') + ' online' : 'Lobby open', true)
    },
  })
  UI.focus($('hero-play'))
})()
