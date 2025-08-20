/**
 * 2-in-1 file:
 *  - Node mode: HTTP/HTTPS static + WebSocket signaling (pair 1:1)
 *  - Browser mode: WebRTC video peer with deep logs, candidate queueing & renegotiation
 *
 * Localhost test (camera OK on HTTP):
 *   npm init -y
 *   npm i ws
 *   node app.js
 *   -> http://localhost:8080
 *
 * HTTPS for LAN camera:
 *   IP=192.168.1.50
 *   openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
 *     -keyout key.pem -out cert.pem \
 *     -subj "/CN=$IP" -addext "subjectAltName = IP:$IP"
 *   USE_TLS=1 TLS_KEY=key.pem TLS_CERT=cert.pem PORT=8443 node app.js
 *   -> https://192.168.1.50:8443
 */

// ======================= NODE SERVER (signaling + static) =======================
if (typeof window === 'undefined') {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const http = require('http');
  const https = require('https');
  const WebSocket = require('ws');

  const USE_TLS = process.env.USE_TLS === '1';
  const PORT = Number(process.env.PORT || (USE_TLS ? 8443 : 8080));

  function handler(req, res) {
    const send = (p, type) =>
      fs.readFile(p, (err, data) => {
        if (err) { res.writeHead(500); res.end('Server error'); return; }
        res.writeHead(200, { 'Content-Type': type });
        res.end(data);
      });

    if (req.url === '/' || req.url.startsWith('/?')) {
      send(path.join(__dirname, 'index.html'), 'text/html; charset=utf-8');
    } else if (req.url === '/index.html') {
      send(path.join(__dirname, 'index.html'), 'text/html; charset=utf-8');
    } else if (req.url === '/app.js') {
      send(path.join(__dirname, 'app.js'), 'text/javascript; charset=utf-8');
    } else {
      res.writeHead(404); res.end('Not found');
    }
  }

  const server = USE_TLS
    ? https.createServer({
        key: fs.readFileSync(process.env.TLS_KEY || 'key.pem'),
        cert: fs.readFileSync(process.env.TLS_CERT || 'cert.pem'),
      }, handler)
    : http.createServer(handler);

  const wss = new WebSocket.Server({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  // 1:1 pairing (no rooms): first join waits, second pairs.
  let waiting = null;
  function pair(a, b) {
    a.peer = b; b.peer = a;
    a.send(JSON.stringify({ type: 'role', role: 'caller' }));
    b.send(JSON.stringify({ type: 'role', role: 'answerer' }));
    a.send(JSON.stringify({ type: 'info', msg: 'paired' }));
    b.send(JSON.stringify({ type: 'info', msg: 'paired' }));
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'join') {
        if (!waiting) {
          waiting = ws;
          ws.send(JSON.stringify({ type: 'info', msg: 'waiting_for_peer' }));
        } else if (waiting.readyState === WebSocket.OPEN && waiting !== ws) {
          pair(waiting, ws);
          waiting = null;
        } else {
          waiting = ws;
          ws.send(JSON.stringify({ type: 'info', msg: 'waiting_for_peer' }));
        }
      } else if (msg.type === 'signal' && ws.peer && ws.peer.readyState === WebSocket.OPEN) {
        ws.peer.send(JSON.stringify({ type: 'signal', payload: msg.payload }));
      }
    });

    ws.on('close', () => {
      if (waiting === ws) waiting = null;
      if (ws.peer && ws.peer.readyState === WebSocket.OPEN) {
        ws.peer.send(JSON.stringify({ type: 'peer_left' }));
        ws.peer.peer = null;
      }
    });
  });

  // ping/pong cleanup
  setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false; ws.ping();
    });
  }, 30000);

  server.listen(PORT, '0.0.0.0', () => {
    const proto = USE_TLS ? 'https' : 'http';
    console.log(`\nSignaling+Static on ${proto}://localhost:${PORT}`);
    const ifs = os.networkInterfaces();
    console.log('LAN addresses:');
    for (const addrs of Object.values(ifs)) for (const a of addrs || [])
      if (a.family === 'IPv4' && !a.internal) console.log(`  ${proto}://${a.address}:${PORT}`);
    if (!USE_TLS) {
      console.log('\nNote: Camera/mic requires HTTPS or http://localhost (OK). For LAN video, run with USE_TLS=1 and a cert.\n');
    }
  });

} else {

// ======================= BROWSER CLIENT (WebRTC video + logs) =======================
window.addEventListener('DOMContentLoaded', () => {
  // ---- UI refs ----
  const $ = (id) => document.getElementById(id);
  const stateEl = $('state'), roleEl = $('role'), logEl = $('log');
  const wsInput = $('wsUrl');
  const btnConnect = $('btnConnect'), btnReset = $('btnReset');
  const btnDownloadLog = $('btnDownloadLog'), btnClearLog = $('btnClearLog');
  const chkVerbose = $('chkVerbose'), chkShowSDP = $('chkShowSDP');

  const localVideo = $('localVideo'), remoteVideo = $('remoteVideo');
  const videoSelect = $('videoSelect'), audioSelect = $('audioSelect'), resSelect = $('resSelect');
  const btnStart = $('btnStart'), btnStop = $('btnStop'), btnMute = $('btnMute');
  const btnVideoOff = $('btnVideoOff'), btnShare = $('btnShare'), btnRemoteAudio = $('btnRemoteAudio');

  // ---- Logging ----
  let step = 1; const lines = [];
  const ts = () => {
    const d = new Date(), ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${d.toLocaleTimeString()}.${ms}`;
  };
  function log(scope, action, detail) {
    if (!chkVerbose.checked && scope !== 'ERROR') return;
    const line = `[${ts()}] [${String(step++).padStart(3,'0')}] [${scope}] ${action}${detail ? ' — ' + detail : ''}`;
    lines.push(line); logEl.textContent += line + '\n'; logEl.scrollTop = logEl.scrollHeight;
  }
  function logJSON(scope, action, obj, label='') {
    const summary = obj && obj.type ? `type=${obj.type}` : '';
    log(scope, action, `${summary} ${label ? '('+label+')' : ''}`);
    if (chkShowSDP.checked && obj) {
      const txt = JSON.stringify(obj, null, 2).split('\n').map(l => `    ${l}`).join('\n');
      lines.push(txt); logEl.textContent += txt + '\n'; logEl.scrollTop = logEl.scrollHeight;
    }
  }
  function setState(text, cls='warn'){ stateEl.textContent=text; stateEl.className=`pill ${cls}`; }
  function setRole(text){ roleEl.textContent=`role: ${text||'—'}`; }
  btnClearLog.onclick = () => { logEl.textContent=''; lines.length=0; step=1; };
  btnDownloadLog.onclick = () => {
    const blob = new Blob([lines.join('\n')], { type:'text/plain' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = `webrtc-video-debug-${Date.now()}.log`; a.click(); setTimeout(()=>URL.revokeObjectURL(url), 1000);
  };

  // ---- Defaults ----
  const defaultWs = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  wsInput.value = defaultWs;

  // ---- Signaling (WS) ----
  let ws, role='—';
  let makingOffer = false;
  let polite = false;       // answerer acts as "polite" peer
  let ignoreOffer = false;  // glare handling
  let pendingCandidates = []; // queue ICE until SRD

  btnConnect.onclick = () => connectWS();
  btnReset.onclick = () => resetPeer();

  function connectWS(){
    const url = (wsInput.value.trim() || defaultWs);
    ws = new WebSocket(url); log('WS', 'Connecting', url);
    ws.onopen = () => { log('WS', 'open'); ws.send(JSON.stringify({type:'join'})); setState('Signaling connected', 'ok'); btnReset.disabled=false; };
    ws.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'role') {
        role = msg.role; polite = (role === 'answerer'); setRole(role); log('WS','role',role);
        if (role === 'caller') await startAsCaller();
      } else if (msg.type === 'info') {
        log('WS','info', msg.msg);
      } else if (msg.type === 'peer_left') {
        log('WS','peer_left'); setState('Peer left','warn');
      } else if (msg.type === 'signal') {
        const { sdp, candidate } = msg.payload || {};
        if (sdp) { logJSON('SIGNAL','recv SDP', sdp); await handleRemoteSDP(sdp); }
        if (candidate) {
          logJSON('SIGNAL','recv ICE', candidate);
          try {
            if (pc && pc.remoteDescription) {
              await pc.addIceCandidate(candidate);
              log('RTC','addIceCandidate','ok');
            } else {
              pendingCandidates.push(candidate);
              log('RTC','queue ICE','no remoteDescription yet');
            }
          } catch(e){ log('ERROR','addIceCandidate', e.message||String(e)); }
        }
      }
    };
    ws.onclose = () => { log('WS','close'); setState('Signaling closed','warn'); };
    ws.onerror = (e) => log('ERROR','ws', e.message||String(e));
  }

  // ---- WebRTC ----
  const iceServers = [
    { urls:'stun:stun.l.google.com:19302' },
    { urls:'stun:global.stun.twilio.com:3478?transport=udp' },
  ];
  let pc = null, localStream = null, remoteStream = new MediaStream();

  // Autoplay-safe remote video
  remoteVideo.muted = true;
  btnRemoteAudio.onclick = () => {
    remoteVideo.muted = !remoteVideo.muted;
    btnRemoteAudio.textContent = remoteVideo.muted ? 'Unmute Remote' : 'Mute Remote';
    remoteVideo.play().catch(()=>{});
  };

  async function ensureDevices(){
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter(d=>d.kind==='videoinput'), mics = devices.filter(d=>d.kind==='audioinput');
    videoSelect.innerHTML = cams.map((d,i)=>`<option value="${d.deviceId}">${d.label||'Camera '+(i+1)}</option>`).join('');
    audioSelect.innerHTML = mics.map((d,i)=>`<option value="${d.deviceId}">${d.label||'Mic '+(i+1)}</option>`).join('');
  }

  function parseRes(val){
    const [w,h] = val.split('x').map(Number); return { width:w, height:h };
  }

  async function startCamera(){
    const vid = videoSelect.value || undefined;
    const aud = audioSelect.value || undefined;
    const { width, height } = parseRes(resSelect.value);
    const constraints = {
      video: { deviceId: vid ? {exact:vid} : undefined, width, height, frameRate:{ideal:30} },
      audio: { deviceId: aud ? {exact:aud} : undefined, echoCancellation:true, noiseSuppression:true }
    };
    log('GUM','getUserMedia', JSON.stringify({width,height}));
    try {
      const s = await navigator.mediaDevices.getUserMedia(constraints);
      if (localStream) stopStream(localStream);
      localStream = s;
      localVideo.srcObject = localStream;
      btnStop.disabled = false; btnMute.disabled = false; btnVideoOff.disabled = false; btnShare.disabled = false;

      if (pc) {
        for (const track of localStream.getTracks()) {
          pc.addTrack(track, localStream);
          log('RTC','addTrack', track.kind);
        }
        await renegotiate(); // ensure remote sees new tracks immediately
      }
    } catch (e) {
      log('ERROR','getUserMedia', e.message||String(e));
      alert('getUserMedia failed (HTTPS or permissions required). See log.');
    }
  }

  function stopStream(s){ s.getTracks().forEach(t=>t.stop()); }

  btnStart.onclick = async () => { await ensureDevices(); await startCamera(); };
  btnStop.onclick = () => {
    if (localStream){ stopStream(localStream); localStream=null; localVideo.srcObject=null; }
    btnStop.disabled = true; btnMute.disabled = true; btnVideoOff.disabled = true; btnShare.disabled = true;
  };
  btnMute.onclick = () => {
    if (!localStream) return;
    for (const t of localStream.getAudioTracks()) t.enabled = !t.enabled;
    btnMute.textContent = localStream.getAudioTracks().some(t=>t.enabled) ? 'Mute' : 'Unmute';
  };
  btnVideoOff.onclick = () => {
    if (!localStream) return;
    for (const t of localStream.getVideoTracks()) t.enabled = !t.enabled;
    btnVideoOff.textContent = localStream.getVideoTracks().some(t=>t.enabled) ? 'Video Off' : 'Video On';
  };
  btnShare.onclick = async () => {
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video:true, audio:false });
      const screenTrack = display.getVideoTracks()[0];
      const sender = pc.getSenders().find(s=>s.track && s.track.kind==='video');
      if (sender) { log('RTC','replaceTrack','screen->video'); await sender.replaceTrack(screenTrack); }
      screenTrack.onended = async () => {
        const camTrack = localStream?.getVideoTracks()[0];
        if (camTrack && sender) { log('RTC','replaceTrack','camera'); await sender.replaceTrack(camTrack); }
      };
    } catch (e) { log('ERROR','getDisplayMedia', e.message||String(e)); }
  };

  function createPC(){
    if (pc) try{ pc.close(); }catch{}
    pc = new RTCPeerConnection({ iceServers });
    log('RTC','new RTCPeerConnection');
    setState('RTC init','warn');

    // Ensure a/v m-lines exist even before tracks
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });

    pc.onicegatheringstatechange = () => log('RTC','iceGatheringState', pc.iceGatheringState);
    pc.oniceconnectionstatechange = () => log('RTC','iceConnectionState', pc.iceConnectionState);
    pc.onconnectionstatechange = () => {
      log('RTC','connectionState', pc.connectionState);
      if (pc.connectionState === 'connected') { setState('Connected','ok'); btnRemoteAudio.disabled = false; }
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') setState(pc.connectionState,'err');
    };

    pc.onnegotiationneeded = async () => { log('RTC','onnegotiationneeded'); await renegotiate(); };

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        logJSON('RTC','onicecandidate', e.candidate, 'local->send');
        ws && ws.send(JSON.stringify({ type:'signal', payload:{ candidate: e.candidate } }));
      } else {
        log('RTC','onicecandidate','end-of-candidates');
      }
    };

    remoteStream = new MediaStream();
    remoteVideo.srcObject = remoteStream;
    pc.ontrack = (ev) => {
      log('RTC','ontrack', `${ev.track.kind}`);
      if (ev.streams && ev.streams[0]) {
        remoteVideo.srcObject = ev.streams[0];
      } else {
        remoteStream.addTrack(ev.track);
        remoteVideo.srcObject = remoteStream;
      }
      remoteVideo.play().catch((err)=>log('ERROR','remoteVideo.play', err.message||String(err)));
    };

    if (localStream) {
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
        log('RTC','addTrack', track.kind);
      }
    }
  }

  async function startAsCaller(){
    createPC();
    try {
      makingOffer = true;
      log('RTC','createOffer()');
      const offer = await pc.createOffer({ offerToReceiveAudio:true, offerToReceiveVideo:true });
      logJSON('RTC','createOffer OK', offer);
      await pc.setLocalDescription(offer);
      log('RTC','setLocalDescription(offer) OK');
      ws && ws.send(JSON.stringify({ type:'signal', payload:{ sdp: pc.localDescription } }));
      logJSON('SIGNAL','send SDP', pc.localDescription, 'offer');
    } catch (e) {
      log('ERROR','createOffer/setLocal', e.message||String(e));
    } finally {
      makingOffer = false;
    }
  }

  async function renegotiate() {
    try {
      makingOffer = true;
      log('RTC','renegotiate: createOffer()');
      const offer = await pc.createOffer();
      logJSON('RTC','renegotiate createOffer OK', offer);
      await pc.setLocalDescription(offer);
      log('RTC','renegotiate: setLocalDescription(offer) OK');
      ws && ws.send(JSON.stringify({ type:'signal', payload:{ sdp: pc.localDescription } }));
      logJSON('SIGNAL','send SDP', pc.localDescription, 'renegotiate offer');
    } catch (e) {
      log('ERROR','renegotiate', e.message||String(e));
    } finally {
      makingOffer = false;
    }
  }

  async function handleRemoteSDP(desc){
    if (!pc) createPC();
    try {
      const offerCollision = (desc.type === 'offer') && (makingOffer || pc.signalingState !== 'stable');
      ignoreOffer = !polite && offerCollision;
      if (ignoreOffer) { log('RTC','ignore remote offer due to glare (impolite side)'); return; }

      log('RTC', `setRemoteDescription(${desc.type})`);
      await pc.setRemoteDescription(desc);
      log('RTC', `setRemoteDescription(${desc.type}) OK`);

      if (desc.type === 'offer') {
        const answer = await pc.createAnswer();
        logJSON('RTC','createAnswer OK', answer);
        await pc.setLocalDescription(answer);
        log('RTC','setLocalDescription(answer) OK');
        ws && ws.send(JSON.stringify({ type:'signal', payload:{ sdp: pc.localDescription } }));
        logJSON('SIGNAL','send SDP', pc.localDescription, 'answer');
      }

      // Flush any queued ICE now that SRD is set
      if (pc.remoteDescription && pendingCandidates.length) {
        log('RTC','flush queued ICE', String(pendingCandidates.length));
        for (const c of pendingCandidates) {
          try { await pc.addIceCandidate(c); } catch(e){ log('ERROR','addIceCandidate(flush)', e.message||String(e)); }
        }
        pendingCandidates = [];
      }
    } catch (e) {
      log('ERROR','handleRemoteSDP', e.message||String(e));
    }
  }

  async function resetPeer(){
    try { pc && pc.close(); } catch {}
    pc = null; setState('Peer reset','warn'); log('RTC','reset');
    btnRemoteAudio.disabled = true; remoteVideo.muted = true; btnRemoteAudio.textContent = 'Unmute Remote';
    if (ws && ws.readyState === WebSocket.OPEN) { ws.close(); setRole('—'); }
  }

  // Preload device lists
  if (navigator.mediaDevices?.enumerateDevices) { ensureDevices().catch(()=>{}); }

  // Auto-connect when served by this server
  if (location.host) { connectWS(); }
});
} // end browser
