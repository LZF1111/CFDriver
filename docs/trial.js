const $ = (selector) => document.querySelector(selector);
const offer = $('meta[name="ped-offer"]').content;
const live = location.protocol === 'https:' && /^[a-f0-9]{64}$/.test(offer);
const localPreview = location.protocol === 'file:' && offer === 'preview';
const form = $('#accept');
const identity = $('#identity');
const invitation = $('#invitation');
const pro = document.body.dataset.edition === 'pro';
const submit = $('button[type="submit"]');
const organization = form.elements.organization;
const signer = form.elements.signer;
const popup = $('#confirmation');
const installer = $('#installer');
let signed = false;

$('#print').hidden = false;
$('#print').addEventListener('click', () => window.print());
form.reset();
form.hidden = !live && !localPreview;
if (live) {
  identity.disabled = false;
  identity.hidden = false;
  if (pro) {
    invitation.hidden = false;
    invitation.disabled = false;
    $('#sign-title').textContent = '专业版签署与兑换';
    installer.textContent = '下载 PED Studio Pro · Windows x64';
  }
} else if (localPreview) {
  $('#sign-title').textContent = '试用流程预览';
  submit.textContent = '预览确认结果';
}

function update() {
  const company = live && form.elements.role.value === 'organization';
  $('#company').hidden = !company;
  organization.disabled = !company;
  organization.required = company;
  const missingName = live && (!signer.value.trim() || (company && !organization.value.trim()));
  submit.disabled = missingName || !form.checkValidity();
}
form.addEventListener('input', update);
form.addEventListener('change', update);
$('#dismiss').addEventListener('click', () => popup.close());

function showReceipt(result, submission) {
  signed = true;
  $('#result-title').textContent = '协议已签署';
  $('#result-message').textContent = '下载链接限当前浏览器使用，10 分钟内有效，可下载一次。请保存回执。';
  const identityText = submission.organization ? `${submission.organization}，经办人：${submission.signer}` : submission.signer;
  const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });
  const record = `试用版本：${$('#release').textContent}\n试用方：${identityText}\n回执编号：${result.receipt}\n签署时间：${beijing.format(result.acceptedAt)} 北京时间\n试用截止：${beijing.format(result.trialEnds)} 北京时间`;
  $('#receipt').textContent = record;
  $('#digest').textContent = result.sha256;
  $('#delivery').hidden = false;
  const copy = [$('#contract').innerText.replace($('#print').innerText, ''), ...Array.from(form.querySelectorAll('.check'), row => `已确认：${row.innerText}`), record, `协议标识：${offer}`, `安装包 SHA-256：${result.sha256}`].join('\n\n');
  $('#save').onclick = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([copy], {type: 'text/plain;charset=utf-8'}));
    link.download = `PED-Studio-${result.receipt}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  installer.href = `./download/${result.receipt}`;
  installer.addEventListener('click', () => {
    setTimeout(() => {
      installer.removeAttribute('href');
      installer.hidden = true;
      $('#result-message').textContent = '已请求下载。若下载失败，请保留回执编号并联系许可方。';
    }, 0);
  }, {once: true});
  setTimeout(() => {
    if (installer.hidden) return;
    installer.removeAttribute('href');
    installer.hidden = true;
    $('#result-message').textContent = '下载链接已到期。请保留回执编号并联系许可方。';
  }, result.expiresAt - result.acceptedAt);
  form.reset();
  form.replaceChildren(submit);
  submit.textContent = '查看签署回执';
  submit.disabled = false;
  popup.showModal();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (signed) return popup.showModal();
  if (submit.disabled || !form.reportValidity()) return;
  if (!live) {
    $('#result-title').textContent = '在线签署与下载尚未开放';
    $('#result-message').textContent = '这是流程预览，未签约、未收集签署信息。正式开放后，成功签署才会在此显示下载链接和回执。';
    popup.showModal();
    form.reset();
    update();
    return;
  }
  const submission = {offer, ...Object.fromEntries(new FormData(form))};
  if (pro) {
    submission.proCode = submission.proCode.trim();
    form.elements.proCode.value = '';
  }
  submission.signer = submission.signer.trim();
  if (submission.organization) submission.organization = submission.organization.trim();
  submit.disabled = true;
  form.inert = true;
  submit.textContent = '正在确认签署…';
  $('#problem').textContent = '';
  try {
    const response = await fetch(pro ? './redeem' : './accept', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, redirect: 'error',
      body: JSON.stringify(submission), signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok) {
      $('#problem').textContent = result.error || '签署未完成，请联系许可方。';
      if (response.status === 410) {
        form.reset();
        form.replaceChildren($('#problem'));
      }
      return;
    }
    if (!/^[a-f0-9-]{36}$/.test(result.receipt) || !/^[a-f0-9]{64}$/.test(result.sha256)) throw Error('Invalid receipt');
    showReceipt(result, submission);
  } catch {
    $('#problem').textContent = '未能确认签署结果。请联系 lizifeng@ipe.ac.cn 核对签署记录，确认前请勿重复提交。';
  } finally {
    form.inert = false;
    if (!signed && submit.isConnected) {
      submit.textContent = '同意并签署';
      update();
    }
  }
});
