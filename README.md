# <img src="./docs/media/ped.png" width="38" height="38" alt="" align="absmiddle"> PED Studio

**Process Engineering Driver Studio**

## 任何想法，都能在这里展开。

PED Studio 是面向任何创意工作的通用工作台。写作、设计、资料研究、产品构思、编程、数据分析和工程仿真，都可以从一个目标开始。多个智能体分工尝试、互相检查，文件、图表、草稿和报告留在同一个项目里，方便继续修改和交付。

[查看产品与实机界面](https://lzf1111.github.io/CFDriver/) · [标准版下载](https://lzf1111.github.io/CFDriver/trial.html) · [Pro 兑换下载](https://lzf1111.github.io/CFDriver/pro.html) · [联系与反馈](mailto:lizifeng@ipe.ac.cn)

![PED Studio 桌面端的三维结果、图层版本和智能体会话](./docs/media/workspace.webp)

## 任何有创造力的工作，都可以从这里开始

你可以让它写一篇文章、整理一套课程、构思一个产品、做一组视觉方向、搭一个小工具、分析一批数据，或者把模糊的工程问题变成可核验的仿真方案。工作台不限定领域，智能体根据目标和你提供的材料组织步骤。只要工作需要创造、判断和迭代，就可以在这里展开。

常见工作包括：写作与内容、视觉与设计、资料与研究、产品与原型、软件与自动化、数据与仿真。

## 一次提出目标，多个智能体协作

> 这批实验里，哪几组数据值得重测？

你只需和主智能体沟通。它先确认重复实验和偏差判据，再让子智能体分别整理数据、核对仪器日志，按样品编号交叉检查。交付的重测清单附有原始记录、对比图和复算脚本。

在桌面端按 `Ctrl + P` 搜索并行运行，可以选择多个模型，再指定一个模型汇总结果。图中选用 Big Pickle、DeepSeek 和 MiMo。GPT 调度多个 Gemini 的方案需要额外的接口与调度配置，当前试用包没有内置 Gemini。

![三路并行运行及自动融合设置](./docs/media/parallel.webp)

## 专业仿真是差异化能力，不是使用边界

> 风量再大一点，颗粒会被吹走吗？

PED Studio 先确认你关心的是颗粒在床内的分布，还是从出口带走的质量。两种问题需要不同的观测数据。CFDriver 让这个通用工作台进一步具备过程工程仿真、结果查看和数值复核能力。

- **颗粒升得更高吗？** 固定分布器和网格，比较三种进气负荷。对距床底 0.5 至 1.0 米的 6,000 个等面积单元取平均，本例上半段固含率依次为 4.49%、9.17% 和 13.99%。
- **多少颗粒离开了设备？** 需要明确出口、统计时段及回流处理方式，记录并积分固相质量通量。仅凭床内分布图不能推算带出量。

CFDriver 在求解前核对网格、单位和边界条件，在授权预算内运行 OpenFOAM，再根据实际保存的场文件和流量复核结果。[公开通道算例](https://github.com/LZF1111/CFDriver-Runtime/blob/v3.6.1/docs/guide-zh.md)中，即使求解日志正常结束，只要缺少指定的 0.10 秒速度场，交付检查仍会提示复核。

![CFDriver 实机界面，三种负荷下的固相体积分数使用相同色标](./docs/media/bed.webp)

<details>
<summary>查看鼓泡塔、喷雾工作台、搅拌槽和圆柱绕流</summary>

![CFDriver 读取 35 秒的液相速度场 U.water 并积分得到 82 条流线](./docs/media/column-water.webp)

![从气液鼓泡塔中截面观察气泡羽流](./docs/media/bubble.webp)

![CONVERGE 喷雾颗粒结果与智能体会话并排显示](./docs/media/spray.webp)

![搅拌槽内的 38 条三维速度流线和 CFDriver 图层设置](./docs/media/tank.webp)

![搅拌槽仿真演示的智能体报告节选](./docs/media/report.webp)

![圆柱绕流模拟数据导入 PED Studio 后的涡量场](./docs/media/cylinder.webp)

</details>

## 标准版与 Pro

**标准版 3.5.1** 支持 Windows 10 / 11 x64，内置 CFDriver 和 VTK，可离线查看三维结果。支持人工与智能体接力编辑图层、恢复视图版本，并根据已完成的试验推荐下一组复算参数。提交求解需要授权的计算环境。

**PED Studio Pro 0.1.0** 增加 Reactor Genesis 反应器设计及微信模块。可与标准版独立安装，受邀用户通过 [Pro 兑换入口](https://lzf1111.github.io/CFDriver/pro.html) 确认协议并在本机解密安装包。

两版均接入 AIcode 和 Fflux。首次联网可直接使用 Big Pickle，AIcode 提供 5 个免填密钥的模型选项。配置合法的 Fflux 凭据并重启后，可选择获授权的 GPT 系列模型。安装包不含用户密钥或付费额度。DeepSeek、Kimi、GLM、GPT 等独立接口接入方案须另行确认，具体可用范围取决于地区政策与服务商授权。

本期试用截至北京时间 2027 年 2 月 28 日，仅供中国大陆境内网络下的内部评估。后续版本更新不免费提供。请先确认试用协议。标准版通过 GitHub Releases 下载，Pro 兑换码只在本机使用。请勿转发安装包或兑换码。

欢迎反馈意见或咨询部署：[lizifeng@ipe.ac.cn](mailto:lizifeng@ipe.ac.cn)。

## CFDriver 开源运行库

本仓库的 [CFDriver 技术文档与快速入门](./CFDriver.md) 介绍了 OpenFOAM 算例检查、运行时验证和基准测试。开源运行库继续遵循 [MIT 许可证](./LICENSE)，独立提供的 PED Studio 试用版适用其软件试用协议。
