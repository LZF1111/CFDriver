const find = (selector) => document.querySelector(selector);
const menu = find('.menu');
const sections = find('#sections');

function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  sections.classList.toggle('open', open);
}
menu.addEventListener('click', () => toggleMenu(menu.getAttribute('aria-expanded') !== 'true'));
document.addEventListener('click', (event) => {
  if (!menu.contains(event.target)) toggleMenu(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && sections.classList.contains('open')) {
    toggleMenu(false);
    menu.focus();
  }
});

const tasks = {
  data: {
    prompt: find('#task-prompt').textContent,
    plan: find('#task-plan').textContent,
    work: find('#task-work').textContent,
    result: find('#task-result').textContent,
  },
  code: {
    prompt: '把每周手工合并报表的流程，做成一个小工具。',
    plan: '读取几份样表，先和你确认重复行如何处理、哪些列必须保留，以及同事用什么系统。',
    work: '一个智能体编写合并程序，另一个准备缺列、重名和空表等测试数据。',
    result: '运行测试，对照样表核验总数和金额。交付程序、使用说明和未通过检查的记录。',
  },
  research: {
    prompt: '帮我比较这几种技术路线，准备下周的评审会。',
    plan: '从项目资料中提取候选方案，确认评审更关心成本、性能，还是实施周期。',
    work: '不同智能体分别查阅公开资料、整理内部文档、核对报价与测试条件，汇总到同一张表。',
    result: '把可比指标、证据冲突和待确认问题写进评审稿。每项关键判断都附上可回查的出处。',
  },
  simulation: {
    prompt: '搅拌槽底部还有低速区吗？换个转速试试。',
    plan: '核对槽体尺寸、桨型和当前转速，请你确定槽底范围、低速阈值和需要对比的工况。',
    work: '子智能体分别准备工况和检查网格。方案确认后，CFDriver 向授权的计算服务器提交作业。',
    result: '按同一阈值统计各工况的低速区体积占比，附上流线、对比表和需要复核的工况。',
  },
};

const goals = {
  distribution: {
    title: find('#goal-title').textContent,
    text: find('#goal-text').textContent,
  },
  outlet: {
    title: '要算带出量，还需要出口数据',
    text: '床内颗粒升高，不能说明有多少离开了设备。先确认出口、统计时段和回流处理方式，再记录固相质量通量，按时间积分。仅凭这三幅分布图，无法给出带出量。',
  },
};

const scenes = {
  bed: {
    title: find('#scene-title').textContent,
    description: find('#scene-text').textContent,
    alt: find('#screen').alt,
  },
  bubble: {
    title: '气泡羽流向哪一侧偏移？',
    description: '在空气与水的两相算例中，沿塔体中面查看第 35 秒的气相体积分数。移动剖面，核对气体在不同高度和深度的分布。',
    alt: 'PED Studio 中的气液鼓泡塔，Z 为 75 毫米的中截面显示气相体积分数。',
  },
  'column-water': {
    title: '沿流线观察液相循环',
    description: '这幅图由鼓泡塔第 35 秒的液相速度场绘制。沿绿色流线观察整体上升的水流，再看蓝色流线经过哪些回流区域。',
    alt: '鼓泡塔液相速度场的局部可视化，绿色和蓝色分别表示整体上行和下行的流线。',
  },
  spray: {
    title: '在对话旁查看喷雾颗粒',
    description: '在 CFDriver 中打开 CONVERGE 喷雾结果，选择颗粒数据块，按液滴半径着色。在项目会话中，可将当前图层交给智能体继续分析。',
    alt: 'PED Studio 桌面工作台，左侧为喷雾颗粒三维图层和半径色标，右侧为智能体会话。',
  },
  tank: {
    title: '搅拌槽内的三维流线',
    description: '六直叶圆盘涡轮以 240 rpm 转动。透过半透明槽壁，沿流线观察叶轮附近的射流和上下循环区。',
    alt: 'CFDriver 流线视图，半透明槽体内的 38 条三维速度流线',
  },
  mesh: {
    title: '沿搅拌轴检查网格',
    description: '移动剖切平面，查看轴心和近壁区域的网格分布。左侧面板同时显示网格质量和边界统计。',
    alt: 'CFDriver 网格与几何面板上的环形 O-Grid 剖面和网格质量检查结果',
  },
  histogram: {
    title: '量化不同流速的体积占比',
    description: '选中速度场，查看全场体积加权直方图。每根柱子对应一个速度区间，可导出 CSV 继续分析。',
    alt: '三维速度流线下方展开的体积加权速度分布直方图',
  },
  cylinder: {
    title: '圆柱下游的卡门涡街',
    description: '把二维格子玻尔兹曼法计算的演示流场导入 CFDriver，沿 Z 轴查看无量纲涡量。红蓝两色显示尾流中交替排列的正负涡。',
    alt: 'PED Studio 读取圆柱绕流 VTK 数据，显示涡量场和对称色标',
  },
  report: {
    title: '从工况追溯到计算结论',
    description: '在这次搅拌槽联合演示中，智能体汇总了设计输入、网格检查和求解结果。图中轴功率来自 CFD 扭矩计算，工程采用前仍需独立复核。',
    alt: '搅拌槽算例的智能体对话节选，含槽径、转速、轴功率及各项校核记录',
  },
};

function markChoice(attribute, key) {
  for (const button of document.querySelectorAll(`[data-${attribute}]`)) {
    button.setAttribute('aria-pressed', String(button.dataset[attribute] === key));
  }
}

for (const button of document.querySelectorAll('[data-task]')) {
  button.addEventListener('click', () => {
    const key = button.dataset.task;
    markChoice('task', key);
    for (const [field, text] of Object.entries(tasks[key])) find(`#task-${field}`).textContent = text;
  });
}

for (const button of document.querySelectorAll('[data-goal]')) {
  button.addEventListener('click', () => {
    const key = button.dataset.goal;
    markChoice('goal', key);
    find('#goal-title').textContent = goals[key].title;
    find('#goal-text').textContent = goals[key].text;
  });
}

const toggleSample = find('#toggle-sample');
const checkedVerdict = find('#verdict').textContent;
const missingAction = toggleSample.textContent;
toggleSample.addEventListener('click', () => {
  const missing = find('#sample').classList.toggle('missing');
  find('#verdict').textContent = missing
    ? '需要复核。0.10 秒的速度场缺失。先找回原始快照，无法恢复时再调整输出计划并重算。'
    : checkedVerdict;
  toggleSample.textContent = missing ? '恢复原始速度场' : missingAction;
});

const screenshot = find('#screen');
function showScene(key) {
  const scene = scenes[key];
  const views = find(`[data-view="${key}"]`)?.closest('.views');
  for (const group of document.querySelectorAll('.views')) group.hidden = group !== views;
  markChoice('case', views?.querySelector('button').dataset.view ?? key);
  if (views) markChoice('view', key);
  screenshot.src = `media/${key}.webp`;
  screenshot.alt = scene.alt;
  find('#scene-title').textContent = scene.title;
  find('#scene-text').textContent = scene.description;
}
for (const button of document.querySelectorAll('[data-case], [data-view]')) {
  button.addEventListener('click', () => showScene(button.dataset.case ?? button.dataset.view));
}
find('#see-bed').addEventListener('click', () => showScene('bed'));

const lightbox = find('#lightbox');
const viewer = find('.viewer-body');
const zoom = find('.zoom');
function setZoom(active) {
  viewer.classList.toggle('actual-size', active);
  zoom.setAttribute('aria-pressed', String(active));
  zoom.textContent = active ? '适应窗口' : '原图大小';
  viewer.scrollTo((viewer.scrollWidth - viewer.clientWidth) / 2, (viewer.scrollHeight - viewer.clientHeight) / 2);
}
find('#enlarge').addEventListener('click', () => {
  find('#image-title').textContent = find('#scene-title').textContent;
  find('#large-screen').src = screenshot.src;
  find('#large-screen').alt = screenshot.alt;
  lightbox.showModal();
  setZoom(false);
});
zoom.addEventListener('click', () => setZoom(!viewer.classList.contains('actual-size')));
find('.close').addEventListener('click', () => lightbox.close());
lightbox.addEventListener('click', (event) => {
  if (event.target === lightbox) lightbox.close();
});
