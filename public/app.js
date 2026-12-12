(function () {
  var $ = function (i) { return document.getElementById(i); };
  var tok = null, msgs = [];
  try { tok = localStorage.getItem('bd_token'); } catch (e) {}

  function setTok(t) { tok = t; try { t ? localStorage.setItem('bd_token', t) : localStorage.removeItem('bd_token'); } catch (e) {} }
  function api(path, body) {
    var o = { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' } };
    if (tok) o.headers.Authorization = 'Bearer ' + tok;
    if (body) o.body = JSON.stringify(body);
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 401 && tok && path.indexOf('/auth/') < 0) logout();
        if (!r.ok) throw new Error(j.error || 'Request failed');
        return j;
      });
    });
  }
  function logout() { setTok(null); msgs = []; $('chat').textContent = ''; show(); }
  function show() {
    $('auth').hidden = !!tok; $('app').hidden = !tok; $('out').hidden = !tok;
    if (tok) { me(); models(); }
  }
  function me() {
    api('/api/me').then(function (j) {
      $('who').textContent = j.email;
      $('bal').textContent = '$' + j.balanceUsd.toFixed(2);
      $('exp').textContent = j.expiresAt ? 'Expires ' + new Date(j.expiresAt).toLocaleString() : 'The 24-hour timer starts at your first message';
    }).catch(function () {});
  }
  function models() {
    api('/api/models').then(function (list) {
      var s = $('model'); s.textContent = '';
      list.forEach(function (m) {
        var o = document.createElement('option'); o.value = m.id;
        o.textContent = m.id + ' ($' + m.promptPer1M.toFixed(2) + ' in / $' + m.completionPer1M.toFixed(2) + ' out per 1M tokens)';
        s.appendChild(o);
      });
    }).catch(function (e) { $('cmsg').textContent = e.message; });
  }
  function bubble(cls, text) {
    var d = document.createElement('div'); d.className = 'm ' + cls; d.textContent = text;
    $('chat').appendChild(d); $('chat').scrollTop = $('chat').scrollHeight;
  }
  function auth(kind) {
    $('amsg').textContent = '';
    api('/api/auth/' + kind, { email: $('em').value.trim(), password: $('pw').value })
      .then(function (j) { setTok(j.token); $('pw').value = ''; show(); })
      .catch(function (e) { $('amsg').textContent = e.message; });
  }

  $('login').onclick = function () { auth('login'); };
  $('signup').onclick = function () { auth('signup'); };
  $('out').onclick = logout;

  $('packs').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-pack]'); if (!b) return;
    $('pmsg').textContent = '';
    api('/api/credits/order', { pack: b.dataset.pack }).then(function (o) {
      if (!window.Razorpay) throw new Error('Checkout could not load. Check your connection and try again.');
      new window.Razorpay({
        key: o.key, amount: o.amount, currency: 'INR', order_id: o.orderId,
        name: 'Borrowed Desk', description: 'AI day credits',
        handler: function () {
          $('pmsg').textContent = 'Payment received. Adding your credit...';
          var n = 0, t = setInterval(function () { me(); if (++n >= 6) { clearInterval(t); $('pmsg').textContent = ''; } }, 2000);
        }
      }).open();
    }).catch(function (e) { $('pmsg').textContent = e.message; });
  });

  $('send').onclick = function () {
    var text = $('txt').value.trim(); if (!text) return;
    msgs.push({ role: 'user', content: text }); bubble('u', text); $('txt').value = '';
    $('send').disabled = true; $('cmsg').textContent = 'Thinking...';
    api('/api/chat', { model: $('model').value, messages: msgs }).then(function (j) {
      msgs.push({ role: 'assistant', content: j.reply }); bubble('a', j.reply);
      $('bal').textContent = '$' + j.balanceUsd.toFixed(2); $('cmsg').textContent = ''; me();
    }).catch(function (e) {
      msgs.pop(); bubble('e', e.message); $('cmsg').textContent = '';
    }).then(function () { $('send').disabled = false; });
  };
  show();
})();
