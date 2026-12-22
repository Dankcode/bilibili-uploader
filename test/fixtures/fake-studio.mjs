/**
 * A stand-in for studio.youtube.com, built only for tests: the same kinds of
 * elements the editor reads (page config with CHANNEL_ID, channel link and
 * name, title/description boxes, a Save button that is disabled until
 * something changes, a toast). Nothing here is copied from Studio.
 */
import http from 'node:http';

export function startFakeStudio({ channelId, channelName, videos }) {
  const state = { channelId, channelName, videos: structuredClone(videos), failSave: false, saves: 0 };
  const shell = (body) => `<!doctype html><html><head><meta charset="utf-8"><script>
    var ytcfg = { data_: { CHANNEL_ID: ${JSON.stringify(state.channelId)} }, get(key) { return this.data_[key]; } };
  </script></head><body>
  <ytcp-navigation-drawer><a href="https://www.youtube.com/channel/${state.channelId}">avatar</a><div id="entity-name">${state.channelName}</div></ytcp-navigation-drawer>
  ${body}</body></html>`;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    const send = (code, html, headers = {}) => { response.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers }); response.end(html); };
    if (request.method === 'POST' && url.pathname === '/save') {
      let body = ''; request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const { id, description } = JSON.parse(body);
        if (state.failSave) { response.writeHead(500); response.end(); return; }
        state.videos[id].description = description; state.saves += 1;
        response.writeHead(200); response.end('{}');
      });
      return;
    }
    if (url.pathname === '/ServiceLogin') return send(200, '<p>Sign in</p>');
    const match = url.pathname.match(/^\/video\/([^/]+)\/edit$/);
    if (match) {
      if (match[1] === 'SIGNEDOUT00') return send(302, '', { location: '/ServiceLogin' });
      const video = state.videos[match[1]];
      if (!video) return send(302, '', { location: `/channel/${state.channelId}/videos` });
      return send(200, shell(`
        <ytcp-video-info><a href="https://youtu.be/${match[1]}">link</a></ytcp-video-info>
        <ytcp-video-title><div id="textbox" contenteditable="true">${video.title}</div></ytcp-video-title>
        <ytcp-video-description><div id="textbox" contenteditable="true"></div></ytcp-video-description>
        <ytcp-button id="save" disabled aria-disabled="true"><button>Save</button></ytcp-button>
        <script>
          const box = document.querySelector('ytcp-video-description #textbox');
          box.innerText = ${JSON.stringify(video.description)};
          const save = document.getElementById('save');
          const setDisabled = (value) => { if (value) save.setAttribute('disabled', ''); else save.removeAttribute('disabled'); save.setAttribute('aria-disabled', String(value)); };
          box.addEventListener('input', () => setDisabled(false));
          save.addEventListener('click', async () => {
            if (save.hasAttribute('disabled')) return;
            const result = await fetch('/save', { method: 'POST', body: JSON.stringify({ id: ${JSON.stringify(match[1])}, description: box.innerText }) });
            const toast = document.createElement('ytcp-toast');
            toast.innerText = result.ok ? 'Changes saved' : "Error: couldn't save changes";
            document.body.append(toast);
            if (result.ok) setDisabled(true);
          });
        </script>`));
    }
    return send(200, shell('<h1>Channel dashboard</h1>'));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
