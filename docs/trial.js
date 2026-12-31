const form = document.querySelector('#accept');
const submit = form.querySelector('button[type=submit]');
const popup = document.querySelector('#confirmation');
const installer = document.querySelector('#installer');
const print = document.querySelector('#print');
const expires = Date.parse('2027-03-01T00:00:00+08:00');
const download = 'https://github.com/LZF1111/CFDriver/releases/download/ped-studio-v3.5.1/PED-Studio-3.5.1-win-x64.exe';
let record;

function update() {
  const expired = Date.now() >= expires;
  submit.disabled = expired || !form.checkValidity();
  if (submit.disabled) {
    installer.removeAttribute('href');
    popup.close();
  }
  document.querySelector('#problem').textContent = expired ? '本期试用已结束。请联系许可方咨询后续版本。' : '';
}

form.reset();
update();
form.addEventListener('input', update);
form.addEventListener('change', update);
window.addEventListener('pageshow', update);
print.hidden = false;
print.addEventListener('click', () => window.print());
document.querySelector('#dismiss').addEventListener('click', () => popup.close());
popup.addEventListener('close', () => installer.removeAttribute('href'));
installer.addEventListener('click', (event) => {
  update();
  if (submit.disabled) event.preventDefault();
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  update();
  if (submit.disabled) return;
  const terms = document.querySelector('#contract').innerText.replace(print.innerText, '');
  const time = new Date().toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai'});
  const checks = Array.from(form.querySelectorAll('.check'), row => `已确认：${row.innerText}`);
  record = [terms, ...checks, `确认版本：PED Studio 3.5.1\n本机时间：${time} 北京时间\n本记录由浏览器生成，未上传。`].join('\n\n');
  installer.href = download;
  popup.showModal();
});
document.querySelector('#save').addEventListener('click', () => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([record], {type: 'text/plain;charset=utf-8'}));
  link.download = 'PED-Studio-3.5.1-试用协议与确认记录.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
