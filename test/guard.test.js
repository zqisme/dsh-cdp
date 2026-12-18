import test from 'node:test';
import assert from 'node:assert/strict';
import { __test, apply } from '../lib/index.js';

test('host route trust guard', () => {
  const { isLocalHost, isTrustedRequester, isThisHost, isLocalShell, isSameSiteTrusted, routeRejection } = __test ?? {};
  assert.equal(typeof isTrustedRequester, 'function', 'isTrustedRequester must be exported for tests');
  assert.equal(typeof routeRejection, 'function', 'routeRejection must be exported for tests');

  const request = (headers, socket) => ({ headers, socket });
  const host = '127.0.0.1:3080';

  // --- the loopback Host guard keeps working ------------------------------
  assert.equal(isLocalHost(request({ host })), true);
  assert.equal(isLocalHost(request({ host: 'localhost:8080' })), true);
  assert.equal(isLocalHost(request({ host: '[::1]:3080' })), true);
  assert.equal(isLocalHost(request({ host: 'evil.example:3080' })), false);
  assert.equal(isLocalHost(request({})), false);

  // --- shell callers stay allowed -----------------------------------------
  assert.equal(isTrustedRequester(request({ host })), true, 'curl sends no fetch metadata');
  assert.equal(
    isTrustedRequester(request({ host, 'sec-fetch-site': 'none', origin: 'http://127.0.0.1:3080' })),
    true,
    'typing the URL is `none`, not cross-site',
  );

  // --- the panel's own fetch stays allowed --------------------------------
  assert.equal(
    isTrustedRequester(
      request({ host, origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }),
    ),
    true,
  );

  // --- cross-site requests are refused ------------------------------------
  assert.equal(
    isTrustedRequester(request({ host, 'sec-fetch-site': 'cross-site' })),
    false,
    'a page on another origin must not reach the route',
  );
  assert.equal(
    isTrustedRequester(
      request({ host, 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:3080' }),
    ),
    false,
    'same-site is still not same-origin',
  );
  assert.equal(
    isTrustedRequester(request({ host, origin: 'http://evil.example' })),
    false,
    'a foreign Origin is refused even without fetch metadata',
  );
  assert.equal(
    isTrustedRequester(request({ host, origin: 'http://127.0.0.1:9999' })),
    false,
    'a different port is a different origin',
  );
  assert.equal(isTrustedRequester(request({ host, origin: 'not a url' })), false);
  assert.equal(
    isTrustedRequester(request({ host, origin: 'null', 'sec-fetch-site': 'cross-site' })),
    false,
  );

  // --- LAN bind: Host fence now accepts the listener's own address --------
  const lanHost = '192.168.124.2:3080';
  const lanSocket = { remoteAddress: '192.168.124.2', localAddress: '192.168.124.2' };
  const mappedLanSocket = { remoteAddress: '::ffff:192.168.124.2', localAddress: '192.168.124.2' };
  const remoteSocket = { remoteAddress: '192.168.124.13', localAddress: '192.168.124.2' };
  const lanShell = request({ host: lanHost }, lanSocket);
  const lanBrowser = request(
    { host: lanHost, origin: 'http://192.168.124.2:3080', 'sec-fetch-site': 'same-origin', cookie: 'dsh-auth-x=y' },
    lanSocket,
  );

  assert.equal(isThisHost(request({ host: lanHost }, lanSocket)), true, 'bind IP is ours');
  assert.equal(isThisHost(request({ host: 'evil.example:3080' }, lanSocket)), false, 'foreign domain is never ours');
  assert.equal(isThisHost(request({ host: '127.0.0.1:3080' }, lanSocket)), true, 'loopback stays accepted');
  assert.equal(isThisHost(request({}), lanSocket), false, 'missing Host is refused');

  assert.equal(isLocalShell(lanShell), true, 'agent shell on this machine');
  assert.equal(isLocalShell(request({ host: lanHost }, mappedLanSocket)), true, 'IPv4-mapped remote compares equal');
  assert.equal(isLocalShell(request({ host: lanHost }, remoteSocket)), false, 'another LAN device is not local');
  assert.equal(isLocalShell(request({ host: 'evil.example:3080' }, lanSocket)), false, 'DNS-rebinding Host is refused');
  assert.equal(isLocalShell(lanBrowser), false, 'a browser page is not a shell caller');
  assert.equal(
    isLocalShell(request({ host: lanHost, 'sec-fetch-site': 'cross-site' }, lanSocket)),
    false,
    'a cross-site page cannot impersonate a shell caller',
  );

  // --- routeRejection: delegate to the host, only 401 may fall through ----
  const ctxWith = (rejection) => ({ get: (name) => name === 'connection' ? { requestRejection: () => rejection } : undefined });
  const throwing = { get: () => ({ requestRejection: () => { throw new Error('trust layer crashed') } }) };
  const missing = { get: () => undefined };

  assert.equal(isSameSiteTrusted(request({ host, 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isSameSiteTrusted(request({ host, 'sec-fetch-site': 'same-site' })), false, 'pin remains stricter than Connection');
  assert.equal(isSameSiteTrusted(request({ host, 'sec-fetch-site': 'cross-site' })), false);

  assert.equal(routeRejection(lanShell, ctxWith(undefined)), undefined, 'authenticated shell/request passes');
  assert.equal(routeRejection(lanBrowser, ctxWith(undefined)), undefined, 'authenticated browser passes');
  assert.equal(
    routeRejection(request({ host: lanHost, 'sec-fetch-site': 'same-site' }, lanSocket), ctxWith(undefined)),
    403,
    'same-site is refused even when the host trust layer would admit',
  );
  assert.equal(routeRejection(lanShell, ctxWith(401)), undefined, '401 + local shell is admitted');
  assert.equal(routeRejection(lanBrowser, ctxWith(401)), 401, '401 + browser still needs login');
  assert.equal(routeRejection(request({ host: lanHost }, remoteSocket), ctxWith(401)), 401, '401 + remote LAN is refused');
  assert.equal(routeRejection(lanShell, ctxWith(403)), 403, '403 is never overridden by the shell exception');
  assert.equal(routeRejection(lanShell, ctxWith(500)), 403, 'unknown status fails closed');
  assert.equal(routeRejection(lanShell, missing), 503, 'missing connection fails closed');
  assert.equal(routeRejection(lanShell, throwing), 403, 'throwing connection fails closed');

  // DSH 0.3.0+: admit() needs a ctx that injected connection.authentication, so
  // apply() hands routeRejection a prepared caller. routeRejection takes it as
  // its third argument, which is what these cases exercise.
  const admitOf = (admission) => () => admission;
  const admitCtx = { get: (name) => name === 'connection' ? {} : undefined };
  assert.equal(routeRejection(lanShell, admitCtx, admitOf({ peer: {} })), undefined, '0.3.0 admit: peer is admitted');
  assert.equal(routeRejection(lanBrowser, admitCtx, admitOf({ rejection: 401 })), 401, '0.3.0 admit: 401 + browser needs login');
  assert.equal(routeRejection(lanShell, admitCtx, admitOf({ rejection: 401 })), undefined, '0.3.0 admit: 401 + local shell admitted');
  assert.equal(routeRejection(lanShell, admitCtx, admitOf({ rejection: 403 })), 403, '0.3.0 admit: 403 is never overridden');
  assert.equal(routeRejection(lanShell, admitCtx, admitOf({ rejection: 503 })), 503, '0.3.0 admit: 503 is preserved');
  assert.equal(routeRejection(lanShell, admitCtx, () => { throw new Error('admit crashed') }), 403, '0.3.0 admit throwing fails closed');
  assert.equal(routeRejection(lanShell, admitCtx, () => null), 503, '0.3.0 admit unavailable fails closed');
  assert.equal(routeRejection(lanShell, admitCtx, () => undefined), 503, '0.3.0 admit returning undefined fails closed');
  assert.equal(routeRejection(lanShell, admitCtx, () => ({})), 503, '0.3.0 admit returning {} fails closed');
  assert.equal(routeRejection(lanShell, admitCtx, () => 'ok'), 503, '0.3.0 admit returning a non-object fails closed');
  assert.equal(routeRejection(lanShell, admitCtx, () => ({ peer: undefined })), 503, '0.3.0 admit peer must have a value');
  assert.equal(routeRejection(lanShell, admitCtx, () => ({ peer: null })), 503, '0.3.0 admit peer must not be null');

  // An anomalous admit() result must not fall through to a 0.2.x
  // requestRejection() implementation that would have admitted the request.
  const bothCtx = {
    get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined),
  };
  assert.equal(routeRejection(lanShell, bothCtx, () => undefined), 503, 'no fallback on undefined admit');
  assert.equal(routeRejection(lanShell, bothCtx, () => ({})), 503, 'no fallback on empty admit');

  // --- loopback bind: returning from --host to the default launcher --------
  const loopSocket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
  const loopV6Socket = { remoteAddress: '::1', localAddress: '::1' };
  const loopShell = request({ host: '127.0.0.1:3080' }, loopSocket);
  const localhostShell = request({ host: 'localhost:3080' }, loopSocket);
  const loopBrowser = request(
    { host: 'localhost:3080', origin: 'http://localhost:3080', 'sec-fetch-site': 'same-origin', cookie: 'dsh-auth-x=y' },
    loopSocket,
  );

  assert.equal(isThisHost(loopShell), true, 'loopback Host accepted after returning to local');
  assert.equal(isThisHost(localhostShell), true, 'localhost Host accepted');
  assert.equal(isLocalShell(loopShell), true, 'agent shell on loopback');
  assert.equal(isLocalShell(localhostShell), true, 'localhost shell caller');
  assert.equal(isLocalShell(request({ host: '[::1]:3080' }, loopV6Socket)), true, 'IPv6 loopback shell caller');
  assert.equal(routeRejection(loopShell, ctxWith(401)), undefined, '401 + loopback shell admitted');
  assert.equal(routeRejection(localhostShell, ctxWith(401)), undefined, '401 + localhost shell admitted');
  assert.equal(routeRejection(loopBrowser, ctxWith(undefined)), undefined, 'logged-in local GUI passes');
  assert.equal(routeRejection(loopBrowser, ctxWith(401)), 401, 'local browser without cookie still needs login');
  assert.equal(
    routeRejection(request({ host: '127.0.0.1:3080' }, { remoteAddress: '192.168.124.13', localAddress: '127.0.0.1' }), ctxWith(401)),
    401,
    'remote peer is not a local shell even on a loopback listener',
  );
});

test('disposing one apply() instance does not clear another instance admit caller', async () => {
  const makeInstance = () => {
    const cleanups = [];
    const routes = [];
    const connection = { admit: () => ({ peer: { id: 'peer' } }) };
    const addEffect = (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    };
    const ctx = {
      effect: addEffect,
      get: (name) => (name === 'connection' ? connection : undefined),
      webServer: {
        register: (route) => {
          routes.push(route);
          return () => {};
        },
      },
      inject: (names, callback) => {
        if (names.includes('connection.authentication')) {
          callback({ effect: addEffect, get: ctx.get });
        }
        if (names.includes('skills')) {
          callback({ skills: { register: () => () => {} } });
        }
      },
    };
    apply(ctx, {});
    return {
      routes,
      connection,
      dispose: async () => {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      },
    };
  };

  const first = makeInstance();
  const second = makeInstance();
  try {
    await first.dispose();

    const headers = {};
    let body = '';
    const res = {
      statusCode: 0,
      writeHead(status, h) {
        this.statusCode = status;
        Object.assign(headers, h);
      },
      end(chunk = '') {
        body += chunk;
      },
    };
    const req = {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    };
    await second.routes[0].handler(req, res);
    assert.equal(res.statusCode, 200, 'the second instance still admits requests after the first disposes');
    assert.equal(JSON.parse(body).ok, true);
  } finally {
    await second.dispose();
  }
});
