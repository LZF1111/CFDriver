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
  creative: {
    prompt: '把这个想法变成一套让人愿意继续了解的内容和视觉方案。',
    plan: '先确认受众、语气、使用场景和交付形式，再把想法拆成可修改的文字、图片提示和页面结构。',
    work: '一个智能体整理素材并写出初稿，另一个提出视觉方向，第三个从读者和使用者角度挑出难懂或不够有说服力的地方。',
    result: '交付文案、视觉方向、页面草图和修改清单。每个版本都保留在项目里，可以继续迭代或交给人工完成。',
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
    title: '同一座流化床，三种负荷',
    description: '从左到右依次是低负荷、额定负荷和超负荷。三组采用相同的 60 × 200 网格和色标。暖色区域的固相体积分数更高。',
    alt: 'CFDriver 中三种负荷下的固相体积分数云图与共用色标。',
  },
  'column-water': {
    title: find('#scene-title').textContent,
    description: find('#scene-text').textContent,
    alt: find('#screen').alt,
  },
  bubble: {
    title: '气泡羽流向哪一侧偏移？',
    description: '第 35 秒，Z = 75 mm 中截面上的气相体积分数 alpha.air 平均为 7.94%。为看清羽流，色标上限设为 0.16，超过上限的区域显示为同一颜色。',
    alt: 'PED Studio 中的气液鼓泡塔，Z 为 75 毫米的中截面显示气相体积分数。',
  },
  genesis: {
    title: 'Pro 中的反应器设计',
    description: '这是 Reactor Genesis 的 50 L 冷水搅拌釜示例。剖开三维几何，逐层检查挡板、叶轮和搅拌轴，再导出 CAD 文件。几何检查与实际混合效果需要分别验证。',
    alt: 'PED Studio Pro 0.1.0 中的搅拌釜设计参数和三维剖切视图。',
  },
  spray: {
    title: '在对话旁查看喷雾颗粒',
    description: '打开 CONVERGE 喷雾样例中的 Parcels 数据块，读取 185,732 条颗粒记录。预览中的抽样点按液滴半径着色。',
    alt: 'PED Studio 桌面工作台，左侧为喷雾颗粒三维图层和半径色标，右侧为智能体会话。',
  },
  tank: {
    title: '搅拌槽内的三维流线',
    description: '六直叶圆盘涡轮以 240 rpm 转动。透过半透明槽壁，沿流线观察叶轮附近的射流和上下循环区。',
    alt: 'CFDriver 流线视图，半透明槽体内的 38 条三维速度流线',
  },
  mesh: {
    title: '沿搅拌轴检查网格',
    description: '在与流线相同的算例里，移动垂直于搅拌轴的剖切平面，查看轴心与近壁网格。左侧面板显示网格质量和单元数量。',
    alt: 'CFDriver 网格与几何面板上的环形 O-Grid 剖面和网格质量检查结果',
  },
  histogram: {
    title: '量化不同流速的体积占比',
    description: '在第 300 步，对 89,604 个单元按体积加权，平均流速为 0.35944 m/s。直方图展示每个流速区间所占的体积比例。',
    alt: '三维速度流线下方展开的体积加权速度分布直方图',
  },
  cylinder: {
    title: '圆柱下游的卡门涡街',
    description: '用二维格子玻尔兹曼法计算雷诺数为 100 的圆柱绕流，再把结果导入 CFDriver。红蓝两色标出正负涡量，色标范围为 −1.8 至 1.8。',
    alt: 'PED Studio 读取圆柱绕流 VTK 数据，显示涡量场和对称色标',
  },
  report: {
    title: '从工况追溯到计算结论',
    description: '搅拌槽演示会话节选。由第 300 步的模拟扭矩 1.4834 N·m 和转速 240 rpm 算得轴功率 37.28 W。图中“CFD 实测”指求解器输出，未做台架实测。',
    alt: '搅拌槽算例的智能体对话节选，含槽径、转速、轴功率及各项校核记录',
  },
};

const demos = {
  parallel: [find('#demo-note').textContent, find('#demo-screen').alt],
  fusion: ['打开运行设置，选择自动融合和负责汇总的模型。也可以关闭融合，自己比较每次运行的回答。', '运行设置中启用自动融合，并选用 Big Pickle 汇总结果。'],
  models: ['在会话中切换 AIcode 或已授权的 Fflux。模型选择器会列出可用选项、上下文和输入类型。', '桌面模型选择器展示 AIcode、Fflux 和可用模型列表。'],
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

for (const button of document.querySelectorAll('[data-demo]')) {
  button.addEventListener('click', () => {
    const key = button.dataset.demo;
    markChoice('demo', key);
    const image = find('#demo-screen');
    image.src = `media/${key}.webp`;
    image.alt = demos[key][1];
    image.closest('button').dataset.zoomTitle = button.textContent;
    find('#demo-note').textContent = demos[key][0];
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
  for (const group of document.querySelectorAll('#gallery .views')) group.hidden = group !== views;
  markChoice('case', views?.querySelector('button').dataset.view ?? key);
  if (views) markChoice('view', key);
  screenshot.src = `media/${key}.webp?v=351`;
  screenshot.alt = scene.alt;
  find('#enlarge').dataset.zoomTitle = scene.title;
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
for (const button of document.querySelectorAll('[data-zoom-title]')) {
  button.addEventListener('click', () => {
    const image = button.querySelector('img');
    find('#image-title').textContent = button.dataset.zoomTitle;
    find('#large-screen').src = image.src;
    find('#large-screen').alt = image.alt;
    lightbox.showModal();
    setZoom(false);
  });
}
zoom.addEventListener('click', () => setZoom(!viewer.classList.contains('actual-size')));
find('.close').addEventListener('click', () => lightbox.close());
lightbox.addEventListener('click', (event) => {
  if (event.target === lightbox) lightbox.close();
});
