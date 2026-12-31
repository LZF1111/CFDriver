const form = document.querySelector('#redeem');
const input = document.querySelector('#pro-code');
const submit = form.querySelector('button[type=submit]');
const progress = document.querySelector('#progress');
const statusLine = document.querySelector('#status');
const fallback = document.querySelector('#fallback');
const local = document.querySelector('#local-file');
const save = document.querySelector('#save-pro');
const expires = Date.parse('2027-03-01T00:00:00+08:00');
const size = 376847440;
const expected = 'afb9dca76f5efac1c2b02c0d1afcf617f75150cd1eb68cef97cac82e70bd1d53';
const blockSize = 4 * 1024 * 1024;
const blocks = Math.ceil(size / blockSize);
const tagSize = 16;
const headerSize = 32;
const packedSize = headerSize + size + blocks * tagSize;
const firstPart = headerSize + blockSize + tagSize;
const partSize = 4 * (blockSize + tagSize);
const onlinePartTimeoutMs = 600_000;
let running = false;

function message(text, error = false) {
  statusLine.textContent = text;
  statusLine.toggleAttribute('data-error', error);
}

function clearDownload() {
  if (save.hasAttribute('href')) URL.revokeObjectURL(save.href);
  save.removeAttribute('href');
  save.hidden = true;
}

function update() {
  const allowed = form.querySelectorAll('input[type=checkbox]:checked').length === 2 && Date.now() < expires;
  fallback.hidden = !allowed;
  submit.disabled = !allowed || running || !input.value.trim() || !crypto.subtle;
  if (!allowed) {
    clearDownload();
    fallback.open = false;
    local.value = '';
  }
  if (Date.now() >= expires) message('本期试用已结束，请联系许可方。', true);
  else if (!crypto.subtle) message('请使用新版 Edge 或 Chrome，通过 HTTPS 打开本页。', true);
}

async function readPart(index, file) {
  const offset = index === 0 ? 0 : firstPart + (index - 1) * partSize;
  const length = Math.min(index === 0 ? firstPart : partSize, packedSize - offset);
  if (file) return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  const url = `./pro-0dfecceb/${String(index).padStart(2, '0')}.bin`;
  let response;
  try {
    response = await fetch(url, {credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(onlinePartTimeoutMs)});
  } catch (error) {
    throw Error(error.name === 'TimeoutError' ? 'transfer-timeout' : 'transfer');
  }
  if (!response.ok) throw Error('transfer');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== length) throw Error('transfer');
  return bytes;
}

async function unlock(code, file) {
  if (file && file.size !== packedSize) throw Error('file');
  const first = await readPart(0, file);
  const header = first.subarray(0, headerSize);
  if (new TextDecoder().decode(header.subarray(0, 8)) !== 'PEDPRO01') throw Error('file');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({
    name: 'PBKDF2', hash: 'SHA-256', salt: header.subarray(8, 24), iterations: 1_000_000,
  }, material, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
  const iv = new Uint8Array(12);
  iv.set(header.subarray(24));
  const counter = new DataView(iv.buffer);
  let block = 0;
  let output;
  // Authenticate the first block before allocating the installer or fetching the other parts.
  for (let index = 0; block < blocks; index++) {
    const part = index === 0 ? first.subarray(headerSize) : await readPart(index, file);
    for (let offset = 0; offset < part.length; offset += blockSize + tagSize) {
      counter.setUint32(8, block, false);
      const bytes = part.subarray(offset, offset + blockSize + tagSize);
      const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv, additionalData: header}, key, bytes)
        .catch(() => { throw Error(block === 0 ? 'code' : 'corrupt'); });
      if (!output) output = new Uint8Array(size);
      output.set(new Uint8Array(plain), block * blockSize);
      progress.value = ++block;
    }
    message(`正在本机解密 ${Math.floor(block * 100 / blocks)}%`);
  }
  message('正在校验安装包，请稍候…');
  const digest = await crypto.subtle.digest('SHA-256', output);
  const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  if (hex !== expected) throw Error('corrupt');
  return new Blob([output], {type:'application/octet-stream'});
}

form.reset();
update();
function checkExpiry() {
  const remaining = expires - Date.now();
  if (remaining > 0) setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
  else update();
}
checkExpiry();
fallback.addEventListener('toggle', () => {
  if (!fallback.open) local.value = '';
});
fallback.querySelector('a').addEventListener('click', event => {
  update();
  if (fallback.hidden) event.preventDefault();
});
form.addEventListener('input', () => {
  clearDownload();
  message('');
  update();
});
form.addEventListener('change', update);
window.addEventListener('pagehide', () => {
  input.value = '';
  clearDownload();
  message('');
});
window.addEventListener('pageshow', update);
save.addEventListener('click', (event) => {
  update();
  if (save.hidden) event.preventDefault();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  update();
  if (submit.disabled || !form.reportValidity()) return;
  const code = input.value.trim();
  const file = fallback.open ? local.files[0] : undefined;
  input.value = '';
  clearDownload();
  running = true;
  for (const field of form.elements) field.disabled = true;
  progress.hidden = false;
  progress.max = blocks;
  progress.value = 0;
  message('正在读取加密包并在本机核验兑换码…');
  try {
    const installer = await unlock(code, file);
    if (Date.now() >= expires) return;
    save.href = URL.createObjectURL(installer);
    save.hidden = false;
    message('解密成功，SHA-256 校验一致。请点击下方按钮保存 Windows 安装包。');
    save.focus();
  } catch (error) {
    const errors = {
      code: '兑换码不正确或加密文件已损坏。请核对大小写后重新输入。',
      corrupt: '文件完整性校验失败，请重新获取加密包。',
      file: '请选择完整的 Pro 0.1.0 加密文件，扩展名为 .ped。',
      'transfer-timeout': 'GitHub 分片响应超时。请重试，或先下载完整 .ped 文件后使用本地文件方式。',
    };
    message(errors[error.message] ?? '无法完成下载。请检查网络或可用内存，也可以用下方的本地文件方式重试。', true);
    if (error.message !== 'code') fallback.open = true;
  } finally {
    running = false;
    progress.hidden = true;
    for (const field of form.elements) field.disabled = false;
    update();
  }
});
