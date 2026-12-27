// Which matcher auto-align uses: the built-in NCC, or the user's own endpoint.
// Settings persist on this device; the token only for this tab's session.

import type { AlignRequest, ProviderId } from './align-worker';
import { remoteHost, testRemote, type RemoteConfig, type Transport } from './remote';
import { readJson } from './storage';
import { $ } from './ui';

interface MatcherSettings {
  provider: ProviderId;
  transport: Transport;
  address: string;
}

const KEY = 'align-matcher';
const TOKEN_KEY = 'align-matcher-token';
const DEFAULTS: MatcherSettings = { provider: 'ncc', transport: 'http', address: '' };

function load(): MatcherSettings {
  return { ...DEFAULTS, ...readJson<Partial<MatcherSettings>>(KEY) };
}

const token = () => sessionStorage.getItem(TOKEN_KEY) ?? undefined;

/** The matcher fields of an auto-align request. */
export function matcherRequest(): Pick<AlignRequest, 'provider' | 'remote'> {
  const s = load();
  if (s.provider !== 'remote' || !s.address) return { provider: 'ncc' };
  return { provider: 'remote', remote: { transport: s.transport, address: s.address, token: token() } };
}

/** Where a remote run uploads to, or undefined for the local matcher. */
export function remoteDestination(): string | undefined {
  const r = matcherRequest().remote;
  return r && remoteHost(r);
}

export function bindMatcherSettings(onChange: () => void) {
  const dialog = $<HTMLDialogElement>('matcher');
  const form = $<HTMLFormElement>('matcher-form');
  const fields = $<HTMLFieldSetElement>('matcher-remote');
  const transport = $<HTMLSelectElement>('matcher-transport');
  const address = $<HTMLInputElement>('matcher-address');
  const tokenInput = $<HTMLInputElement>('matcher-token');
  const notice = $('matcher-notice');
  const testResult = $('matcher-test-result');
  const radios = form.querySelectorAll<HTMLInputElement>('input[name="matcher-provider"]');

  const chosen = () => ([...radios].find((r) => r.checked)?.value ?? 'ncc') as ProviderId;
  const config = (): RemoteConfig => ({ transport: transport.value as Transport, address: address.value.trim(), token: tokenInput.value.trim() || undefined });

  const refresh = () => {
    fields.disabled = chosen() !== 'remote';
    const space = transport.value === 'space';
    $('matcher-address-label').textContent = space ? 'Address' : 'URL';
    address.placeholder = space ? 'https://….gradio.live or owner/space' : 'http://localhost:7860/lap/match';
    tokenInput.placeholder = space ? 'The notebook’s token, or hf_… for a private Space' : 'Bearer token (if required)';
    const host = address.value.trim() ? remoteHost(config()) : 'the endpoint';
    notice.textContent = `Each auto-align uploads the cropped map and USGS imagery (public domain) of the area to ${host}. Use an endpoint you trust.`;
  };

  $('matcher-open').addEventListener('click', () => {
    const s = load();
    for (const r of radios) r.checked = r.value === s.provider;
    transport.value = s.transport;
    address.value = s.address;
    tokenInput.value = token() ?? '';
    testResult.textContent = '';
    refresh();
    dialog.showModal();
  });
  form.addEventListener('input', refresh);
  form.addEventListener('change', refresh);
  $('matcher-cancel').addEventListener('click', () => dialog.close());

  $('matcher-test').addEventListener('click', async () => {
    testResult.classList.remove('error');
    testResult.textContent = 'Connecting…';
    try {
      testResult.textContent = await testRemote(config());
    } catch (err) {
      testResult.classList.add('error');
      testResult.textContent = (err as Error).message;
    }
  });

  form.addEventListener('submit', (e) => {
    const provider = chosen();
    if (provider === 'remote' && !address.value.trim()) {
      e.preventDefault();
      address.focus();
      testResult.classList.add('error');
      testResult.textContent = transport.value === 'space' ? 'Enter the share link, or a Space as owner/name.' : 'Enter the endpoint URL.';
      return;
    }
    const s: MatcherSettings = { provider, transport: transport.value as Transport, address: address.value.trim() };
    localStorage.setItem(KEY, JSON.stringify(s));
    const t = tokenInput.value.trim();
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
    onChange();
  });
}
