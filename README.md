# <img src="public/pwa-icon-192.png" alt="" width="32" height="32" align="absmiddle" /> 绘坊 · Pictelier · 0.3.66.31

[![简体中文](https://img.shields.io/badge/简体中文-当前页面-blue)](README.md) [![English](https://img.shields.io/badge/English-Readme-lightgrey)](README.en.md)

绘坊（Pictelier）是一款将生成图片保存在自己服务器上的 AI 创作工作台，基于 [GPT Image Playground](https://github.com/XianYuDaXian/gpt_image_playground) 开发。登录同一实例，即可在手机、电脑等设备上随时查看、下载和管理已生成的图片，不必依赖单台设备的浏览器记录。

- **服务器图库与跨设备访问**：生成图片和任务记录集中保存在服务器；在不同设备上登录同一实例，即可访问已有作品。
- **多供应商接入**：支持 Images、Responses、Completions、Google Gemini、Videos、火山方舟／BytePlus Seedream、Meta Muse、Venice、WaveSpeed 和 Kie 等接口模式；按供应商文档配置模型与扩展能力。
- **图像创作与编辑**：支持文生图、参考图编辑、遮罩和透明标注层，以及 SVG 静态预览、GIF 动画预览与原格式下载。具体能力取决于所选接口和模型。
- **任务与素材管理**：保存任务历史、复用提示词和输入图片，支持收藏、归档、批量操作与数据备份。
- **后台与使用码分发**：由管理员集中配置上游 API、访问方式和额度；供应商密钥保存在服务端。
- **本地化与自部署**：提供中英文界面和明暗主题，可通过 Docker 或 1Panel 部署，支持独立路径配置及内网使用。

**快速导航**

- **了解项目**：[界面预览](#section-1) · [更新说明](#release-0-3-66-31) · [AI 脚本使用指南](agent.md)
- **部署**：[Docker](#section-2) · [1Panel](#section-5) · [离线镜像](#section-10)
- **配置**：[编排文件](#section-3) · [环境变量](#section-4) · [端口与路径](#section-7) · [Nginx 反代](#section-8) · [被同步端反代](#sync-nginx)
- **维护**：[更新与备份](#section-11) · [常见问题](#section-12)
- **项目条款**：[开源许可](#section-13) · [隐私政策](#section-14) · [免责声明](#section-15)

<a id="release-0-3-66-31"></a>

## 0.3.66.31 更新说明

先暂停接单、排空队列并停机备份配置、数据和 `APP_SECRET`。先升级来源端，再升级接收端。Docker 保留原挂载，固定并拉取 `ghcr.io/ettijbaqaee/pictelier:0.3.66.31`，或导入[离线镜像](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.31)，再重建容器；只重启不会更新。[Windows 0.3.66.31 R1](https://github.com/EttijBaqaee/Pictelier-Windows/releases/tag/v0.3.66.31-win.1) 跨核心版本升级需手动确认。地址与来源主页一致时可沿用有效配对。文件内续传和失败码补全要求双方都支持 .31 的新功能。

- **同步续传**：同一任务在提交前短暂断线时，接收端会有限重试。核验身份、授权和清单摘要后，已校验文件不重传，未完成文件从已收字节继续，完成后再校验整个文件。任务结束或重启后不保留断点。
- **失败任务**：同步可识别的 HTTP、网络或供应商错误码，不传原始响应。来源、任务和归属一致时，再次同步可补齐旧记录中缺失的错误码，无需删除作品，不覆盖已有报错。来源端没有保存的错误码无法补回。
- **管理员站内信**：支持逐封删除、全部标为已读、确认后删除全部已读，批量删除保留未读。传输中短暂断线后恢复，不再误报定时同步已停用。
- **手机网页**：修复提示出现时向左偏移或被裁切的问题。

<a id="release-0-3-66-30"></a>

## 历史版本：0.3.66.30

- **网页作品墙**：创作框恢复悬浮，毛玻璃更浓，左右两侧可继续浏览、滚动和选择作品。放入参考图或多选时，列表末尾按创作框实际高度留出空间，最后一行和翻页按钮可完整滚到框上方。
- **传输恢复与界面**：断线后等待旧连接释放，同一轮重新校验清单并跳过已校验文件。顶栏区分收发方向和接收槽位的归属；修正详情、搜索、分页和创作区遮挡。
- **时段与计划**：接收端可单独刷新发送端允许时段，界面区分生效计划和待保存修改。按 UTC 调度，浏览器按当地时区显示和录入，兼容旧配对。

- **默认总上传限速 5 MiB/s**：在提供作品的一端打开「跨实例同步 → 发码与授权 → 同步总上传限速」。清单、媒体与补传共享上限，保存后当前传输也会调整。填 `0` 才不限速，普通网页下载不受影响。

- **后台传输**：网页不强制弹窗。管理员可展开、收起或关闭详情；关闭浏览器、切换页面不会取消任务。双方暂停接单和派发，保留原先手动暂停。使用码用户可以登录、退出、搜索、查看原图、播放和下载有权访问的作品、编辑草稿，不能提交或控制同步。备份与恢复仍执行原有维护限制。
- **授权与记录**：来源端可在「发码与授权」逐条修改时段或禁止自动同步。进度按实际待传字节计算，另列文件数、复用和跳过；确认提交前不显示 100%。槽位标记最近失败，管理员可用同一同步编号对照两端日志、时间、触发方式、阶段、校验与入库结果。
- **断线恢复**：提交前若通道意外断开，接收端在同一任务内有限重连。重新验证授权和完整清单后保留已校验文件，未完成的单个文件从头补传。来源文件缺失、不可读或长度不符时，请按清单序号检查来源，不要删除已入库作品。

- **[跨实例同步](#跨实例同步)只填被同步端主页地址**，例如 `https://image.example.com/web/`。接收端可先点「检查连接」查看对方是否启用同步，无需配对码。配对成功或复连时原授权验证通过后，来源端才加密下发当前通道路径，不回退到旧 API 路径。
- **使用 Nginx / OpenResty？** 只给 `syncserver` 放行协议升级还不够。若「检查连接」成功但配对提示「来源不支持专用加密通道」，先检查[来源端主页的反代规则](#sync-nginx)。
- **新增第七项 `SYNCSERVER_BASE_PATH`**：填 `/s/` 时通道为 `/s/syncserver`；留空等同于填 `/`，通道为 `/syncserver`，不继承 API 或主页前缀。仅改同步前缀时，更新来源端配置和[反代](#sync-nginx)即可，无需改接收端地址或重新配对。
- **手动同步和定时同步分开**：配对不传作品。定时时段不限制手动同步。手动成功、增量保存成功或提交待确认后，同一对实例冷却 15 分钟。升级前请核对已有授权，尤其是使用码用户作品的授权。如不希望接收端随时手动同步，请暂停被同步或撤销授权。
- **升级时两端都要升到 `.30`**，包括 [Windows 版](https://github.com/EttijBaqaee/Pictelier-Windows/releases/latest)。暂停接单、排空队列并停服备份，保留数据挂载、配置和 `APP_SECRET`，用[新版镜像](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.30)先重建来源端，再重建接收端。旧地址与主页基础地址一致时沿用有效配对；不一致时改为主页地址并重新配对。

<details>
<summary>历史版本更新说明（0.3.66.15–0.3.66.28）</summary>

<a id="release-0-3-66-28"></a>

## 0.3.66.28 更新说明

- **[备份与恢复](#section-11)**：新增增量备份和「合并作品」。增量备份复用校验通过的媒体分卷，每组可独立恢复。新备份用 `APP_SECRET` 加密清单，媒体和外部分卷索引不加密；兼容旧版明文清单。合并只追加历史作品和对应使用码，覆盖恢复则替换原数据。
- **[跨实例同步](#跨实例同步)**：三个来源槽位，支持手动和定时单向同步。按原始来源和任务编号去重，只请求缺失媒体；不镜像修改或删除。来源端默认关闭，仅小写 `ALLOW_SYNC_SOURCE=yes` 启用。启用后，使用码用户会在图库上方看到红色隐私提醒。
- **定时与预约**：被同步端必须指定每日允许时段（默认 01:00–02:00，最长 12 小时），接收端按小时或天设置间隔，最短 15 分钟。来源端有任务时先等待，满 30 分钟、进入下一周期或时段结束就跳过本次，以最早者为准。
- **配对与隐私（同版本更新）**：使用码作品仅由来源端发码时授权，默认关闭。图库页底列出有效时段。双方交换应用版本，指纹仅显示首尾各 8 位。可暂停被同步而不中断当前传输；接收端管理员通过站内信区分来源关闭同步、暂停和配对授权停用或撤销。两端须重新拉取镜像、重建并重新配对。
- **维护与大图库**：维护期间暂停接单和派发，等待在途任务结束。备份不再截断到 10 万条任务，使用码媒体导出不再限于最近 5,000 条任务。
- **从 0.3.66.27 升级**：先暂停接单并排空队列，停服备份整个数据目录和配置。保留原挂载、路径和 `APP_SECRET`，使用[新版镜像](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.28)重建，核对历史、节点及额度后手动恢复接单。

<a id="release-0-3-66-27"></a>

## 0.3.66.27 更新说明

- **Meta Muse**：在“字节跳动/BytePlus”和“其他协议”之间新增独立服务商。分别创建 [Muse Images 和 Muse Videos 节点](#配置-meta-muse)，支持文生图、参考图编辑、文生视频和图生视频。原节点无需修改。
- **浏览器本地缓存**：管理员和使用码用户均可在设置中查看图片、缩略图和视频占用，刷新站点用量估算。单条缓存异常时会尝试重新获取，不必清空全部缓存。WebKit 隐私模式不允许写入 Blob 时，小文件改存原始字节；隐私窗口关闭后仍可能丢失缓存。
- **从 0.3.66.26 升级**：管理员先暂停接单，等待队列排空，备份完整数据目录及配置。保留原 `APP_SECRET`、挂载和路径，替换镜像并重建容器。核对历史作品、节点和额度后手动恢复接单，无需预先清空缓存。

<a id="release-0-3-66-26"></a>

## 0.3.66.26 更新说明

- **恢复与结算**：重启时视频优先校验已保存文件、补封面，或用原任务 ID 查询。已提交但没有可核对 ID 的视频不会再次发单。多图按成功落盘数结算，明确失败的差额退回，结果不明的请求标为待核对。详情可把缺少的数量回填到输入框；请核对计费、使用码和节点再提交。清除失败任务跳过有原图或视频的记录。
- **并发与图库**：分发设置保留全局任务数，增加单任务并发（默认 2）和共享节点并发（默认 4，可单独覆盖）。节点上限按配置 ID 区分，异步轮询也占用名额。首次文字检索按批构建临时索引，后续仅更新变化记录。非首页新任务显示提示，不插入当前页。
- **传输与提交**：流式接收附件、保存视频；大分包交给浏览器下载，图片对象缓存增加 64 MiB 预算。提交支持 `Idempotency-Key`，同一所有者用同一标识重试相同内容时返回原任务；不同内容返回 409。收据随任务删除，旧客户端不传标识仍可使用。
- **维护与存储**：局域网管理员在“数据管理”中暂停接单，等待上传、队列、生成、下载和维护作业完成后再升级。暂停跨重启保留，升级后手动恢复。可以查看磁盘、分项及各码用量；先预览再确认清理无关联文件、过期的管理员整包备份、日期前指定所有者的非收藏记录，或补缩略图。每批最多 200 项，预览有效 5 分钟，确认时复查；不自动删除。共享文件按引用计逻辑大小，实际释放取决于硬链接和文件系统。
- **从 0.3.66.25 升级**：旧版尚无暂停开关，请先停止新提交、等队列清空，备份整个数据目录和原环境配置。沿用原 `APP_SECRET`、挂载、端口及路径，只替换镜像版本，启动自动迁移。离线包采用本地标签 `pictelier:0.3.66.26` 和 `pull_policy: never`。先核对健康、历史、额度、收藏和媒体，再开放访问。回退请配套恢复升级前快照，切勿双实例共写同一目录。
- **单参考图时附加空白图**：在 API 配置中按节点设置。新建或切换到 xAI Images 时默认开启；OpenAI 兼容 Images、Responses、Chat Completions，Gemini 和火山方舟／BytePlus Seedream 默认关闭。已保存的开关状态和已排队任务的快照继续有效。仅一张参考图时在请求末尾补一张 64×64 纯白 PNG，不写入图库、不改变出图张数，遮罩仍对应第一张原图。在支持的公网参考图模式下使用本站临时签名 URL。请先确认模型接受多图。
- **计费与重试**：手动回填只包含明确失败或未发出的张数，不计待核对项，不会自动提交。Kie 创建请求断连不自动重发；已有上游 ID 仍可取回原结果。大于 24 MiB 或大小未知的视频直接播放，不额外整包缓存。
- **启动诊断**：临时 503 页可刷新，显示数据库、WAL/SHM、目录和可见 `.env` 的状态、文件大小、读写权限、修改时间及磁盘空间，不显示密钥或文件内容。容器环境变量不要求存在 `.env`。镜像入口拒绝不安全的挂载时请查容器日志。
- **依赖与联网**：镜像使用 Node.js 26.15.1、Fastify 5、Vite 8、TypeScript 7 和 Tailwind CSS 4；构建工具不进入运行层。字体、图标、脚本和样式随镜像提供，站外公告图片改为手动打开。保留服务端 GitHub 版本检查和管理员配置的业务请求，不会在启动时安装依赖。源码构建仍需软件源或相应缓存。
- **运行镜像**：用经签名核验、固定摘要的 FFmpeg 9.1 构建专用解码组件，支持常见 MP4/WebM 和 H.264、HEVC、VP9、AV1 等。它不是通用转码器；少见封装可能无法提取封面，但不会丢弃已保存视频。构建参数、许可及对应源码地址保存在 `/opt/ffmpeg/share/licenses`。
- **复核**：构建服务端后运行 `npm run check:references` 和 `npm run check:startup`。两项测试均使用临时目录和回环地址，不需要真实模型密钥。

<a id="release-0-3-66-25"></a>

## 0.3.66.25 更新说明

- **Gemini 自动比例**。在“自动”尺寸下可指定 1K、2K、4K 或 8K，宽高比由模型决定。保留“自动”档位时，分辨率和比例都由模型决定。实际支持的档位取决于上游模型。
- **多图保存**。一次生成多张图片时，即使上游返回的图片内容完全相同，也会逐张保存。修复因此导致任务失败的问题。
- **供应商配置**。Gemini 地址可以直接填写以 `/models/模型名` 结尾的路径。保存配置时会检查空白模型名和超时设置。SVG 图片的格式统一显示为 `svg`。
- **使用码与额度**。恢复旧版使用码的共享总额度，统一图片和视频的余额显示与扣减。修复同时登录多个使用码时，失败任务列表和清理范围不完整的问题。
- **节点授权**。修复“全部可用”后单独切换节点的选中状态。“全部可用”仅覆盖现有节点，后续新增节点默认未授权、额度为 0。
- **访问与隐私**。忽略格式异常的 Cookie，避免影响页面访问。仅管理员可在任务信息中查看供应商接口地址。

<a id="release-0-3-66-24"></a>

## 0.3.66.24 更新说明

- **Google Gemini 原生接口**。在“设置 → API 配置”中选择“谷歌 / Google”，即可通过 Gemini API 使用文生图、单图和多图编辑。参考图默认使用 Base64，也可选择公网 URL。
- **Gemini 模型预设**。切换到 Google 时，若当前模型 ID 和已保存模型均不含 `gemini`，自动补充 `gemini-nano-banana-3`。匹配时忽略大小写，保留已有自定义模型。
- **Gemini 尺寸与结果**。按比例选择 1K、2K、4K 或 8K 时，预览会显示提交给模型的档位与比例。任务卡片和详情显示返回图片的实际尺寸与格式。可用档位取决于上游模型。
- **Completions 尺寸修复**。文生图和参考图编辑都会提交所选的 `size`，自动尺寸使用 `auto`。实际分辨率由上游决定。
- **供应商标签**。节点列表统一用“图片”或“视频”标识用途，具体协议可在 API 配置中查看。

<a id="release-0-3-66-23"></a>

## 0.3.66.23 更新说明

- **服务商分组**：API 配置改为“服务商类型 → API 接口”两级选择，分为 OpenAI 兼容接口、xAI、字节跳动/BytePlus 和其他协议。xAI 包含图片与视频接口，已有配置自动归类。
- **8K 尺寸**：按比例尺寸新增 8K 档位，选中时显示红色提醒“慎用！除非你确认模型真的支持！”。1K、2K、4K 档位沿用原来的尺寸规则。
- **模型预设补全**：OpenAI 兼容接口默认选择 Images；仅在 Images 下、当前及已保存模型均不含 `gpt` 时补充 `gpt-image-2`，不重复添加。
- **xAI 图片选项**：进入 xAI Images 时自动开启 2K 和单参考图附加空白图；已保存的手动关闭状态继续保留。空白图功能兼容直接上传和公网参考图。
- **配置保留**：保留 GPT 图像扩展能力、生成区扩展参数和各接口的专属设置；手机端服务商与接口名称自动换行。
- **使用码编辑**：为已有使用码增加“编辑授权与额度”入口，支持改名、增删 API 授权及调整图片、视频总额度，保留已用记录。名称和额度有变化时显示“√”，点击或在对应输入框按回车保存，移开焦点不保存；输入自动去除空白，名称最多相当于 32 个中文字符。修复全部取消授权仍被视为不限制的问题，并校验每个被扣费使用码的授权。

<a id="release-0-3-66-22"></a>

## 0.3.66.22 更新说明

- **火山方舟 / BytePlus Seedream**：新增 Seedream 5.5、5.0 Pro 协议适配，支持文生图、单图和多图参考图；可选择 Base64 或公网 URL 提交参考图。沿用现有尺寸设置，默认关闭水印，5.0 Pro 可选择标准或快速生成。
- **OpenAI Completions 生图**：新增 `/v1/chat/completions` 协议，支持文生图、单图和多图参考图，并解析消息中的 Base64、Markdown 图片及图片链接。
- **协议列表调整**：统一接口名称和顺序，选中项及下拉选项在空间不足时自动换行，适配手机窄屏。
- **模型预设补全**：选择 Seedream 协议后，已保存模型中不含 `seedream` 时补充 `dola-seedream-5-5-261028` 和 `dola-seedream-5-0-pro-260628`；启用 Grok 兼容模式且没有包含 `grok` 的模型时，补充 `grok-imagine-image-2.0`，避免重复添加。
- **运行镜像精简**：继续复用必要运行依赖，保持精简运行层，移除构建缓存及开发残留。

<details>
<summary>火山方舟 / BytePlus：Seedream 5.5 与 5.0 Pro</summary>

在“供应商/API 配置”中，将“服务商类型”设为“字节跳动/BytePlus”，再选择“Images API (/v1/images)”，填写对应平台的 API 地址、Key 和模型 ID。没有已保存的 Seedream 模型时，会自动补充下表中的两个 BytePlus 模型 ID；使用国内火山方舟时请改为对应的 `doubao-` 模型 ID。国内与海外版使用相同的 JSON `POST /images/generations` 协议，但地址、Key 和模型 ID 必须对应。

| 平台 | Base URL | Seedream 5.5 | Seedream 5.0 Pro |
| --- | --- | --- | --- |
| 火山方舟 | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-seedream-5-5-261028` | `doubao-seedream-5-0-pro-260628` |
| BytePlus | `https://ark.ap-southeast.bytepluses.com/api/v3` | `dola-seedream-5-5-261028` | `dola-seedream-5-0-pro-260628` |

文生图和参考图编辑共用一个模型，最多 10 张参考图；默认使用 Base64，也可开启“参考图使用公网 URL”，检测地址通过后保存。公网链接沿用原图、无损和轻微像素扰动方案；有损 WebP 仍保留透明通道。

尺寸沿用现有设置，不增加模型专用像素上限；最终尺寸以返回图片为准。默认不添加水印，背景由模型默认处理。5.0 Pro 可在扩展参数中选择标准／快速生成。一次选择多张输出时分别请求单图。不支持独立遮罩／标注附件；可将标记画入参考图并通过提示词编辑。图层拆分暂未接入。

官方协议：[火山方舟](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh) · [BytePlus](https://docs.byteplus.com/en/docs/modelark/image-generation-api)

</details>

<a id="release-0-3-66-21"></a>

## 0.3.66.21 更新说明

- **数据库异常提醒**：凭据格式校验通过后，再检查数据库打开、完整性、结构初始化及启动检索。失败时暂停业务，在原地址显示具体原因与处理建议，并每分钟输出不含凭据或数据内容的中英双语日志。
- **APP_SECRET 解密校验**：迁移数据库和恢复任务前，逐条验证已保存的供应商密钥及使用码。无法解密时显示专用提醒，说明原密钥不匹配或加密数据损坏的可能，并提示恢复原密钥或可信备份。
- **红色暂停状态**：“启动已暂停”标签改为红色与淡红背景，适配明暗主题；保留原密钥的中英文提醒继续标红加粗。
- **供应商配置建议**：完成部署后，使用管理员码登录网页，在“供应商/API 配置”中添加和管理供应商。
- **依赖更新**：更新 Node.js 22 运行时、Vite、TypeScript、Fastify 插件、SQLite 驱动和网络请求依赖；保留 Tailwind CSS 3 的现有主题兼容性。
- **镜像裁剪适配**：适配新版 SQLite 驱动的预编译目录，生产镜像仅保留目标平台绑定，移除 Sharp 不需要的 WASM 回退依赖，并继续清理编译残留和开发文件。

> [!CAUTION]
> 升级继续使用原数据目录和原 `APP_SECRET`。密钥格式合格但不能解密已有数据时，也会暂停启动；不要直接更换原密钥或删除数据库。

<a id="release-0-3-66-20"></a>

## 0.3.66.20 更新说明

- **凭据配置校验**：移除固定默认密钥；`APP_SECRET`、`ADMIN_PASSWORD` 均为必填，至少 8 个字符且不得含空白。不合格时暂停业务初始化、保持容器运行，并每分钟输出不包含凭据值的中英双语错误。
- **临时配置提示页**：凭据不合格时，原访问地址显示项目风格的中英双语提示、具体原因和修正步骤，支持明暗主题与手机布局。提示页不开放登录、配置修改或任务接口，健康检查仍返回失败。
- **登录选中描边**：“使用码／管理员”当前选中项增加蓝色圆角描边，切换时同步更新，提升明暗主题下的辨识度。
- **运行镜像清理**：进一步裁剪生产依赖中的类型声明、源码映射、开发样例和已编译依赖的开发源码；保留运行代码、媒体处理能力和许可证，并按 SHA-256 比对省略基础运行层已有的同版本 FFmpeg 共享库副本。Linux amd64 实测镜像约 703 MB，较 0.3.66.19 的约 759 MB 减少约 7.4%。

> [!CAUTION]
> 升级前检查两项凭据。旧凭据缺失、为空、少于 8 个字符或含空白时，本版将显示配置提示页并暂停业务。已有 `APP_SECRET` 不可直接更换，须先迁移加密数据；正常升级继续保留原密钥和数据目录。

<a id="release-0-3-66-19"></a>

## 0.3.66.19 更新说明

- **Pictelier 图标**：登录页、主页和设置页标题旁显示独立设计的画框 P 图标；浏览器标签页提供多尺寸 ICO 与 SVG，手机主屏幕和 PWA 提供 PNG 与自适应裁切图标，并适配手机窄屏布局。
- **登录页版本号**：在登录框正下方居中显示当前版本，随项目版本自动更新，支持中英文和明暗主题。
- **镜像精简**：从干净运行层组装，移除旧补丁层、包管理工具和 SQLite 编译残留；仅打包视频封面所需的 FFmpeg 运行文件与软件编解码库。镜像约 759 MB，离线压缩包约 208 MB，相比 0.3.66.18 分别减少约 40% 和 37%。

<a id="release-0-3-66-18"></a>

## 0.3.66.18 更新说明

- **登录会话缓存复用**：登录有效且身份未变时，切页、返回和刷新保留已下载图片；预览与原图使用会话隔离的原始文件缓存，同图并发请求合并，退出、登录失效或换号时清理，持久缓存容量沿用浏览器配额管理。
- **配置与密钥保护**：使用码可选配置不再返回代理地址及凭据；常规管理接口仅返回脱敏 API Key，保存时留空保留原密钥，管理员主动导出备份仍包含完整配置。
- **Kie 参考图上传**：自定义 Kie 节点使用自身上传接口，官方节点保留官方上传服务；禁止上传请求携带密钥重定向。
- **浏览器隐私隔离**：私有媒体不再进入 Service Worker 缓存；图片、视频缓存和草稿按会话身份隔离，退出或切换身份时清理，并阻止旧请求回写。
- **原图查看性能**：详情和大图仅加载当前原图，缩略图使用预览资源；移除查看时的自动 Canvas 转码，减少重复下载及内存开销。
- **图片任务重启恢复**：校验并保留已保存图片，修复缺失缩略图；可恢复的 Kie 任务只取回原任务结果，不重新生成。无法确认剩余结果时标记中断，保留有效图片及已扣次数，避免重复提交和重复计数。
- **本地字体与依赖**：使用随包提供的 Noto Sans SC、Maple Mono 开源字体，移除外部字体请求，并更新前后端依赖。
- **AI 脚本指南**：更新使用码、配置选择、额度和路径说明；登录页提供不影响界面显示的指南入口。

<a id="release-0-3-66-17"></a>

## 0.3.66.17 更新说明

- **直接复用参考图**：打开历史任务中的参考图大图后，可点击工具栏中的“加入参考图”，将当前原图加入输入区，无需进入高级编辑。生成图片的大图也支持该操作，沿用图片预处理、去重和参考图数量限制。
- **手机端工具栏**：窄屏下缩小按钮字号与间距，必要时等比缩小整行工具栏，保留完整文案并保持单行显示。


<a id="release-0-3-66-16"></a>

## 0.3.66.16 更新说明

- **启动配置检查**：`APP_SECRET` 或 `ADMIN_PASSWORD` 含有首尾或中间空白时，日志指出异常变量，应用暂停启动，容器保持运行；健康检查不会通过。修正编排环境变量后重新创建容器。不自动修剪密钥，日志不输出变量值。
- **登录空白处理**：输入和粘贴时保留原样，点击登录或按回车提交时删除全部空白；使用码、管理员密码和添加使用码统一处理，后端校验同步清理。
- **升级注意**：管理员密码中原有空白需移除。

> [!CAUTION]
> <ins>**已有 `APP_SECRET` 若含空白，须先迁移数据，不能直接修改。**</ins>
>
> 直接修改可能导致原 API Key 和使用码无法使用。

<a id="release-0-3-66-15"></a>

## 0.3.66.15 更新说明

- **公网扰动参考图**：提交任务前生成并保存传输副本。上游下载或重试同一链接时直接读取这份副本，省去取图时的重复编码。
- **副本有效期**：有效链接在服务重启后仍可读取。同一链接始终提供同一份副本，过期副本由服务器自动清理。

</details>

---

<a id="section-1"></a>

## 界面预览

<p align="center">
  <img src="asset/preview-home-0.3.66.19.png" alt="服务器图库与任务管理" width="100%" />
  <img src="asset/preview-settings-0.3.66.19.png" alt="服务器数据管理" width="100%" />
</p>

界面预览（0.3.66.19）：使用演示数据展示服务器图库和数据管理，包含新版图标。

<a id="section-2"></a>

## 1. 获取 Docker 镜像（推荐）

服务器只需 Docker Engine 和 Docker Compose v2，可直接拉取绘坊的镜像，无需安装 Node.js 或在宿主机编译：

```bash
docker pull ghcr.io/ettijbaqaee/pictelier:0.3.66.31
# 跟随绘坊的最新发布版本
docker pull ghcr.io/ettijbaqaee/pictelier:latest
```

正式部署建议固定 `0.3.66.31`。本次发布镜像为 **Linux amd64**，应用使用 UID/GID 1000。GHCR 镜像与 Release 离线镜像使用相同应用内容，不是另行编译的版本。

### 持久化数据目录

默认使用编排项目目录下的 `./docker-data`；在 1Panel 的 `pictelier` 编排中，通常对应 `/opt/1panel/docker/compose/pictelier/docker-data`。也可通过 `APP_DATA_DIR` 指定专用数据目录的绝对路径。

容器启动时准备数据目录及已有文件的 UID/GID 1000 写权限，再以该用户运行应用，无需手动执行 `chown`。请将该目录专用于绘坊；不要挂载系统目录或其他应用的数据。只读挂载、只读文件系统及存储端禁止修改属主等情况仍需在宿主机处理，详见第 10 节。

### 可选：获取源码并在 Docker 内构建

只有需要自行构建时才需要 Git，以及访问基础镜像、npm 和 Debian 软件源：

```bash
git clone --branch v0.3.66.31 https://github.com/EttijBaqaee/pictelier.git /opt/pictelier
cd /opt/pictelier/deploy
cp .env.example .env
```

也可以从 [0.3.66.31 Release](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.31) 下载源码包并解压；`APP_SOURCE_DIR` 应指向含 `package.json`、`server/` 和 `deploy/` 的源码根目录。

生产镜像使用干净的 Debian 运行层，仅携带 Node 运行程序、生产依赖与当前构建产物，不叠加旧版本补丁；构建工具、npm、Yarn 和 SQLite 编译中间文件不会进入最终镜像。FFmpeg 保留视频封面提取所需的软件编解码库，不携带桌面 GPU 驱动；数据目录权限初始化功能保留。

标准源码构建使用 `deploy/Dockerfile`，依赖安装、前端编译和后端编译都在 Docker 内完成。`deploy/Dockerfile.1panel` 是已有 Linux 锁定依赖缓存环境的构建文件，不能直接用于没有 `node_modules` 的干净源码；首次部署请使用标准 `deploy/Dockerfile`。

<a id="section-3"></a>

## 2. 完整编排文件

仓库内模板为 [`deploy/docker-compose.yml`](deploy/docker-compose.yml)。可以直接用于命令行，也可以粘贴进 1Panel 编排编辑器：

**下面的 `environment` 使用映射格式：`APP_BASE_PATH: "值"`，前面不加 `-`。** 如果已有编排使用列表格式，应写成 `- APP_BASE_PATH=值`。不能写成 `- APP_BASE_PATH:/pictelier/`；两种正确写法和完整路径示例见第 6 节。

```yaml
# 必填变量：APP_SECRET、ADMIN_PASSWORD；其余变量均可选，未填写时使用下方默认值。
# ${变量:-默认值} 从同目录 .env 或 1Panel 编排环境变量读取；也可将整个引号内的值改为实际值。
# 例如 APP_BASE_PATH: "web"；留空请写 ""。修改变量后需重新创建容器才能生效。
name: pictelier # 可选：编排项目名；同一服务器部署多套时使用不同名称。

services:
  app:
    # 镜像：推荐固定此版本；可按需改为绘坊的其他已发布标签。
    image: ghcr.io/ettijbaqaee/pictelier:0.3.66.31
    # 可选：本机没有镜像时才拉取；升级时主动执行 docker compose pull app。
    pull_policy: if_not_present
    container_name: pictelier # 可选：容器名；部署多套时必须各不相同。
    restart: unless-stopped # 可选：异常退出或重启服务器后自动启动，手动停止除外。
    ports:
      # APP_PORT 可选，默认 8787：左侧为宿主机端口；右侧容器端口保持 8787。
      - "${APP_PORT:-8787}:8787"
    environment:
      # 以下七项前缀可留空或填 web、/web/ 等，不允许任何空白字符（包括首尾空格）。
      # 主页前缀（含图标、manifest、Service Worker）：web → /web/；默认留空 → /。
      APP_BASE_PATH: "${APP_BASE_PATH:-}"
      # JS/CSS 等构建资源前缀：s → /s/assets/；留空沿用主页前缀；填 / → /assets/。
      # 可单独设置，不需要重新构建镜像。assets 末尾段保持不变。
      ASSETS_BASE_PATH: "${ASSETS_BASE_PATH:-}"
      # 以下五个后端前缀互相独立，留空均不继承主页前缀。
      # API 前缀：a → /a/api/…；默认留空 → /api/…。
      API_BASE_PATH: "${API_BASE_PATH:-}"
      # 媒体前缀：m → /m/media/…；默认留空 → /media/…。
      MEDIA_BASE_PATH: "${MEDIA_BASE_PATH:-}"
      # 可选：供应商公网参考图的独立前缀：r → /r/references/…；默认留空 → /references/…。
      # 仅开启“参考图使用公网 URL”的节点使用；反代保留完整路径和签名参数，修改后需重新检测。
      REFERENCE_BASE_PATH: "${REFERENCE_BASE_PATH:-}"
      # 健康检查前缀：h → /h/health 和 /h/health/；默认留空 → /health 和 /health/。
      HEALTH_BASE_PATH: "${HEALTH_BASE_PATH:-}"
      # 同步服务前缀：/s/ → /s/syncserver；默认留空（等同于 /）→ /syncserver。
      SYNCSERVER_BASE_PATH: "${SYNCSERVER_BASE_PATH:-}"
      # 可选：默认留空，不信任转发 IP；只填实际反向代理 IP 或受限 CIDR，多个值用逗号分隔。
      TRUSTED_PROXIES: "${TRUSTED_PROXIES:-}"
      # 被同步端默认关闭。只有明确设置小写 yes 才允许发码和被其他实例同步；主动接收不受影响。
      ALLOW_SYNC_SOURCE: "${ALLOW_SYNC_SOURCE:-no}"
      # 可选：单文件上传上限，默认 32 MiB；填写 1–1024 的整数。
      UPLOAD_MAX_FILE_MB: "${UPLOAD_MAX_FILE_MB:-32}"
      # 可选：单次上传累计上限，默认 128 MiB；填写 1–2048 的整数。
      UPLOAD_MAX_TOTAL_MB: "${UPLOAD_MAX_TOTAL_MB:-128}"
      # 以下为容器内部运行设置，建议保持原值，避免与端口、挂载和健康检查不一致。
      NODE_ENV: production
      PORT: "8787"
      HOST: "0.0.0.0"
      DATA_DIR: /app/data
      WEB_DIST_DIR: /app/dist
      # 必填：不含空白的固定随机密钥，至少 8 字符，建议 32 字符以上；升级继续使用原值。
      # 可执行 openssl rand -hex 32 生成；填入 .env 或 1Panel 环境变量，勿提交到仓库。
      APP_SECRET: "${APP_SECRET:?Set APP_SECRET in .env}"
      # 必填：不含空白且至少 8 字符的应用管理员密码，与服务器和 1Panel 密码无关。
      ADMIN_PASSWORD: "${ADMIN_PASSWORD:?Set ADMIN_PASSWORD in .env}"
      # 可选：跨域允许来源，默认 *；限定时填写完整协议、域名和端口，不含路径前缀。
      CORS_ORIGIN: "${CORS_ORIGIN:-*}"
      # 供应商由管理员在网页的「API 配置」中管理，不通过编排预设。
    volumes:
      # APP_DATA_DIR 可选，默认 ./docker-data（编排项目目录内）；也可填写绝对路径。
      # 左侧为宿主机专用数据目录，启动时自动准备 UID/GID 1000 写权限；右侧保持 /app/data。
      # 升级必须继续使用原数据目录，避免进入空数据库。
      - "${APP_DATA_DIR:-./docker-data}:/app/data"
    # 启动阶段准备数据目录权限，随后以 UID/GID 1000 运行应用。
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_OVERRIDE
      - FOWNER
      - SETUID
      - SETGID
    mem_limit: 1536m # 可选：容器内存上限，可按服务器资源调整。
    pids_limit: 128 # 可选：容器进程数上限。
    # 可选健康检查，建议保留：自动读取 HEALTH_BASE_PATH，修改前缀无需修改脚本。
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - >-
          const p=process.env.HEALTH_BASE_PATH||''; if(/\s/u.test(p)) process.exit(1);
          fetch('http://127.0.0.1:'+process.env.PORT+'/'+[...p.split('/').filter(Boolean),'health'].join('/'),{redirect:'error'})
          .then(async r=>process.exit(r.status===200&&(await r.json())?.ok===true?0:1)).catch(()=>process.exit(1))
      interval: 20s # 可选：检查间隔。
      timeout: 5s # 可选：单次检查超时。
      retries: 3 # 可选：连续失败阈值。
      start_period: 30s # 可选：启动宽限时间。
    # 可选日志轮转，建议保留，避免日志持续占用磁盘。
    logging:
      driver: json-file
      options:
        max-size: "10m" # 可选：单个日志文件上限。
        max-file: "3" # 可选：保留的日志文件数量。
```

<a id="section-4"></a>

## 3. 环境变量怎么写

命令行部署使用 `deploy/.env`。1Panel 使用该编排的环境变量编辑区，或者编排目录中的 `.env`。**不要把 `.env` 提交到 GitHub。**

下面是首次部署示例，两个密码占位符必须替换：

```dotenv
APP_SECRET=replace-with-a-long-random-secret-at-least-32-characters
ADMIN_PASSWORD=replace-with-your-admin-password
APP_PORT=8787
APP_BASE_PATH=
ASSETS_BASE_PATH=
API_BASE_PATH=
MEDIA_BASE_PATH=
REFERENCE_BASE_PATH=
HEALTH_BASE_PATH=
SYNCSERVER_BASE_PATH=
CORS_ORIGIN=*

# 使用绝对数据路径，避免把数据写到错误目录
APP_DATA_DIR=/opt/pictelier-data
# 仅源码构建时需要；镜像拉取部署可以不填
APP_SOURCE_DIR=

TRUSTED_PROXIES=
ALLOW_SYNC_SOURCE=no
UPLOAD_MAX_FILE_MB=32
UPLOAD_MAX_TOTAL_MB=128
```

`APP_SECRET` 和 `ADMIN_PASSWORD` 均为必填，至少 8 个字符且不得含空白，应用不提供默认密钥或默认管理员密码。任一变量未设置、为空、少于 8 个字符或含空白时，应用暂停业务启动，容器保持运行并在原访问地址显示临时配置提示页，健康检查仍失败；每分钟输出中英双语配置错误，日志和页面均不包含凭据值；修正后需重新创建容器。官方编排模板会提前阻止未填写必填变量的部署。登录表单仅在提交时删除输入中的全部空白。

可用 `openssl rand -hex 32` 生成 `APP_SECRET`。请妥善保管 `.env` 和数据目录；会话签名及供应商密钥加密依赖 `APP_SECRET`。

启动顺序为：先校验 `APP_SECRET` 和 `ADMIN_PASSWORD`，再只读打开已有数据库、校验完整性并验证全部已保存供应商密钥和使用码能否解密，随后初始化数据库结构、检查启动读取和任务检索，最后启动业务。数据库打开、完整性校验、解密、结构初始化或检索失败时，原访问地址显示对应的临时提示页和处理建议，业务与健康检查返回 HTTP 503，每分钟输出不含凭据或数据内容的中英双语错误。解密失败可能是密钥不匹配或加密数据损坏，应恢复原密钥或可信备份。请保留并备份原数据目录，修复后重新启动容器；不要直接删除数据库或更换原密钥。

管理员在网页的“设置 → API 配置”中管理供应商。新库保留名为“环境变量默认节点”的空白表单，填写并保存后才创建可用节点。旧版已保存的节点继续保留。请从旧编排中移除供应商预设参数，服务不再从环境变量创建或更新节点。

主页、资源、API、媒体、公网参考图、健康检查和同步通道七项路径前缀均可留空，但不能包含首尾或中间的空白字符。出错时应用在开库前暂停，返回 HTTP 503 并列出有问题的变量名，不显示值。主页前缀本身无效时，可从应用根路径 `/` 或容器日志查看提示。修正后重新创建容器。

### 服务商与接口

先选择“服务商类型”，再选择该服务商下的“API 接口”：

| 服务商类型 | API 接口 |
| --- | --- |
| OpenAI 兼容接口 | Images API (`/v1/images`)、Responses API (`/v1/responses`)、Completions API (`/v1/chat/completions`) |
| xAI | Images API (`/v1/images`)、Videos API (`/v1/videos`) |
| 谷歌 / Google | Gemini API (`/v1beta`)，调用 `/v1beta/models/{model}:generateContent` |
| 字节跳动/BytePlus | Images API (`/v1/images`)，实际使用方舟 / BytePlus 的 `/api/v3/images/generations` 协议 |
| Meta Muse | Muse Images (`/v1/images`)、Muse Videos (`/v1/videos`) |
| 其他协议 | Venice Images (`/image/*`)、WaveSpeed API (`/api/v3`)、Kie AI Jobs (`/api/v1/jobs`) |

OpenAI 兼容接口默认选择 Images，GPT 图像扩展能力仍在 Images 下配置。xAI 图片与视频分别显示适用选项。按比例尺寸支持 8K，使用前请确认模型支持。

### 配置 Google Gemini

选择“谷歌 / Google”后，填写供应商提供的 API 地址、密钥和模型 ID。填写根地址时会自动补全 `/v1beta`，已有版本路径会保留。预设 `gemini-nano-banana-3` 是可编辑的模型名，请按供应商提供的实际 ID 填写。

自动尺寸由模型决定。自定义宽高会换算成接近的比例和分辨率档位。若上游不支持某个档位，请选择该模型支持的尺寸。编辑图片时，直接上传参考图并在提示词中描述修改要求，Gemini 接口不接受独立遮罩或标注层。

### 配置 Meta Muse

在“设置 → API 配置 → 新增”选择 **Meta Muse**，填写 API Key 并保存。默认地址为 `https://api.meta.ai/v1`。图片和视频分别建节点、分别授权使用码；两者都可用 `@图1`、`@图2` 或 `@Image1`、`@Image2` 按上传顺序引用图片。

- **Muse Images**（`muse-image-2.0`）：文生图或参考图编辑。每次输出 1–10 张 PNG、JPEG 或 WebP；支持 `auto` 或自定义像素尺寸。最多 10 张参考图，重复引用也计数。不补白图，不支持独立蒙版。默认直接发送 Base64 图片，也可启用已验证的公网临时链接。
- **Muse Videos**（`muse-video-2.0`）：文生视频或图生视频，最多 20 张参考图。720p，4–30 整秒，默认 10 秒、16:9，支持 21:9。后端按任务 ID 查询、鉴权下载 MP4；重启后已有 ID 的任务只续查，不重发。暂不支持音视频参考和续写。

节点与上游可能有更低的素材上限。构建服务端后可运行 `npm run check:muse`，使用回环模拟接口，无需真实密钥。官方文档：[图片](https://dev.meta.ai/docs/muse-image.md) · [视频](https://dev.meta.ai/docs/muse-video.md)。

### 编辑已有使用码

管理员进入“设置 → 分发管理”，在已有使用码卡片点击“编辑授权与额度”。卡片顶部的使用码名称有变化时显示“√”，点击或在该输入框按回车保存；离开输入框不会保存。名称最多相当于 32 个中文字符，英文和数字按半个计算，新建和改名使用相同限制，输入中的所有空白字符会自动去除。改名保留使用码本身。点击 API 标签可增加或取消授权；“全部可用”切换为全部开放或全部取消，不选任何 API 就无法调用。

图片、视频额度按 API 分别设置：输入数字修改总额度，也可输入 `+10`、`-5` 增减，额度有变化时显示“√”，点击或在该输入框按回车保存；离开输入框不会保存。输入中的所有空白字符会自动去除。已用次数不会重置，剩余额度为总额度减去已用次数，最低为 0；填 0 表示禁用。操作成功或失败会提示，修改记录可在行为记录中查询。

授权单位是 API 配置节点；若要分别授权同一供应商下的不同模型，可为各模型建立独立 API 配置。

### 参考图使用公网 URL

需要公网参考图的供应商，可在管理员的 API 配置中开启“参考图使用公网 URL”。开启后填写“公网访问地址”，然后点击“检测公网访问”；检测通过后才允许保存。无需在 Docker 编排中添加 `PUBLIC_BASE_URL`。

- 支持 `https://example.com`、`https://example.com:8443`，也支持无证书的 `http://公网IP:端口`。只填写协议、域名或 IP、可选端口，不填主页或媒体路径。上游服务必须能访问该地址；内网部署可使用上游能够访问的内网地址，部分供应商可能只允许 HTTPS。
- 支持 OpenAI 兼容接口的 Images 和 Completions、xAI Images、Google Gemini、火山方舟 / BytePlus 和 Muse Images，与 Codex CLI 模式互斥。没有参考图时继续使用原来的文生图请求；关闭开关后，标准 Images 使用文件上传，Grok 兼容模式和 Muse Images 使用 Base64。
- Completions 使用 `image_url`，Gemini 使用 `fileData.fileUri`，火山方舟 / BytePlus 使用 `image`。建议先确认上游可直接读取该地址的图片。
- Images 模式有参考图时，后端以 JSON 请求 `/v1/images/edits`。标准 Images 使用 `images: [{"image_url":"临时公网链接"}]`，遮罩使用 `mask.image_url`；Grok 兼容模式单图使用 `image: {"url":"临时公网链接"}`，多图使用 `images: [{"url":"临时公网链接"}]`，不支持遮罩。多图均按最终排列提交，具体能力由供应商决定。
- 公网参考图使用独立的 `REFERENCE_BASE_PATH`，不继承主页或媒体前缀。编排中填 `REFERENCE_BASE_PATH: "r"`，公网地址填 `https://example.com`，生成链接就是 `https://example.com/r/references/uploads/…?ref_provider=…&ref_expires=…&ref_signature=…`；留空使用 `/references/…`。`references` 末尾段保留。
- 检测由应用后端通过所填地址读取本次随机生成的临时图片，最多等待 10 秒，并核对图片内容；不调用供应商 API。公网地址、参考图路径反代、签名查询参数或额外登录有误时无法通过。更换公网地址、重新开启开关或更换 `REFERENCE_BASE_PATH` 后需要重新检测；它验证当前服务器能通过该地址访问图片，不能保证供应商所在网络也允许访问。
- 浏览器能访问，但检测仍超时时，请检查应用容器能否回访所填公网地址和端口。防火墙、Docker 桥接网络或路由器不支持 NAT 回环时，容器可能无法访问自身映射端口；应调整回访网络或使用容器可回访的 Nginx 反代入口，再重新检测。HTTP 地址不需要证书。
- 临时链接在任务实际执行时生成，至少有效 1 小时；长请求按“两倍节点请求超时加 60 秒”延长。过期后重新提交任务会获得新链接。签名仅允许读取该节点任务的指定输入图片或遮罩，其他媒体继续要求登录；关闭节点的公网 URL 开关即可使该节点旧链接失效。
- 启用扰动时，传输副本在提交前保存到数据目录的 `reference-cache/`，上游用同一链接重试时直接读取。副本在链接过期后由后台清理。

使用 Nginx 时，参考图反代必须保留完整前缀和查询参数，不应对该路径额外添加 Basic Auth 或网页登录。它只接受指定输入图片或遮罩的临时签名链接；原有媒体路径仍要求登录，不能把 `references` 改写为 `media`：

```nginx
# REFERENCE_BASE_PATH=r 时的示例；留空时改为 location ^~ /references/。
location ^~ /r/references/ {
    # proxy_pass 后不附加 URI，保留原始路径和签名参数。
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_cache off;
}
```

直接通过 `http://公网IP:端口` 访问容器时，开放相应端口即可；若 `REFERENCE_BASE_PATH` 为空，临时链接直接使用 `/references/…`。该配置只改变访问路由，图片保存在持久化数据目录，无需为参考图链接新增挂载。

### 请求超时与 5 分钟报错

`fetch failed | Headers Timeout Error | UND_ERR_HEADERS_TIMEOUT` 表示后端向上游请求时等待响应头超时。底层请求遵循节点设置的超时；上游网关或反向代理也可能有独立限制，只修改 Nginx 的超时不能解决所有请求超时。

在网页的供应商/API 配置中修改“请求超时 (秒)”并保存，再提交新任务。重建容器不会覆盖数据库中已保存的设置。

直连、HTTP/HTTPS 代理和 SOCKS 请求按配置限制一次请求从发出到完整读取正文的总时间。Images / Responses 返回结果图片 URL 时，后续下载单独使用同一个超时秒数；视频结果下载同理。它不代表整个任务的统一总时限：多图多次调用、异步轮询和重试各有自己的计时；Kie / WaveSpeed 结果 CDN 下载原有的每次 120 秒和重试规则继续保留。上游自己的网关或反代超时也仍可能更早结束请求。

<a id="section-5"></a>

## 4. 在 1Panel 中部署

1. 确定专用持久化目录；留空 `APP_DATA_DIR` 时使用编排项目内的 `./docker-data`，首次启动会自动创建并准备写权限。
2. 进入 **容器 → 编排 → 创建编排**，选择编辑编排，名称填写 `pictelier`。
3. 粘贴第 2 节完整 YAML，使用 `ghcr.io/ettijbaqaee/pictelier:0.3.66.31`。
4. 在编排环境变量中填写第 3 节参数，替换 `APP_SECRET` 和 `ADMIN_PASSWORD`。`APP_DATA_DIR` 可留空使用项目内默认目录，也可填写实际数据目录的绝对路径。七项路径按第 6 节分别填写或留空。
5. 创建并启动，面板会拉取镜像并创建容器，不需要下载源码或现场编译。
6. 容器健康状态变为 `healthy` 后，按 `APP_PORT` 和 `APP_BASE_PATH` 访问。推荐再按第 7 节配置 Nginx/HTTPS。

### 在 1Panel 内改用源码构建

下载源码到服务器（例如 `/opt/pictelier`），在环境变量中设置 `APP_SOURCE_DIR=/opt/pictelier`，并把主编排中的 `image` / `pull_policy` 改为下面内容，同时加入 `build`：

```yaml
image: pictelier:0.3.66.31
pull_policy: never
build:
  context: ${APP_SOURCE_DIR}
  dockerfile: deploy/Dockerfile
```

这些键与主编排 `app` 下的 `ports`、`environment` 平级。源码目录必须含 `package.json`、`server/`、`deploy/Dockerfile`；`build.context` 不是 `deploy/` 或 1Panel 编排自身目录。

如果面板版本首次创建未执行构建，可在服务器终端进入 **面板管理的同一份编排目录**，执行 `docker compose build app`，再回面板启动。编排实际路径以面板显示为准，例如 `/opt/1panel/docker/compose/pictelier`。不要另外建立不同数据目录的一套部署。

<a id="section-6"></a>

## 5. 命令行 Docker Compose

把第 2 节 YAML 保存为 `docker-compose.yml`，同目录创建第 3 节的 `.env`，准备好数据目录后：

```bash
docker compose config --quiet
docker compose pull app
docker compose up -d
docker compose ps
docker compose logs --tail=100 app
```

若使用仓库内模板，则在 `/opt/pictelier/deploy` 目录执行上述命令。

### 可选：从源码 Docker 构建

仓库提供 [`deploy/docker-compose.build.yml`](deploy/docker-compose.build.yml) 作为源码构建覆盖文件：

```bash
cd /opt/pictelier/deploy
docker compose -f docker-compose.yml -f docker-compose.build.yml build app
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d
```

该模式使用本地镜像名 `pictelier:0.3.66.31`，不向 GHCR 上传。之后修改环境变量时仍使用相同两个 `-f` 文件。依赖安装和前后端编译均在 Docker 内完成，不需要在宿主机执行 `npm install` 或 `npm run build`。

<a id="section-7"></a>

## 6. 七项路径分别设置

所有参数都是**前缀**，不是完整 URL；`assets`、`api`、`media`、`references`、`health`、`syncserver` 末尾段仍保留。`REFERENCE_BASE_PATH` 专用于供应商读取公网参考图。

```dotenv
APP_BASE_PATH=web
ASSETS_BASE_PATH=s
API_BASE_PATH=a
MEDIA_BASE_PATH=m
REFERENCE_BASE_PATH=r
HEALTH_BASE_PATH=h
SYNCSERVER_BASE_PATH=/s/
```

假设宿主机端口是 `8787`：

| 用途 | 全部留空 | 上面的配置 |
| --- | --- | --- |
| 主页、图标、manifest、Service Worker | `http://服务器IP:8787/` | `http://服务器IP:8787/web/` |
| JS/CSS 等构建资源 | `/assets/…` | `/s/assets/…` |
| API 与 SSE | `/api/…` | `/a/api/…` |
| 媒体 | `/media/…` | `/m/media/…` |
| 供应商公网参考图（临时签名） | `/references/…` | `/r/references/…` |
| 健康检查 | `/health`、`/health/` | `/h/health`、`/h/health/` |
| 跨实例同步通道 | `/syncserver` | `/s/syncserver` |

上述示例中，接收端只填 `http://服务器IP:8787/web/`，不填 `/a/`、`/api` 或同步通道。静态资源和同步服务可共用 `/s/` 前缀，分别访问 `/s/assets/` 和 `/s/syncserver`。`SYNCSERVER_BASE_PATH` 留空等同于填 `/`，通道为 `/syncserver`。是否允许被同步由 `ALLOW_SYNC_SOURCE` 控制，默认关闭。

`ASSETS_BASE_PATH` 可选：**不设置或留空时随 `APP_BASE_PATH`**；填 `/` 表示独立使用根路径 `/assets/`；填 `s` 或 `/s/` 则为 `/s/assets/`。例如主页是 `/web/` 且 assets 留空时，资源仍为 `/web/assets/`。此参数只控制构建资源，不移动图标、manifest 或 Service Worker，也不支持跨域 CDN URL。

例如只把主页放在 `/pictelier/`，其余各项使用根路径：

```dotenv
APP_BASE_PATH=pictelier
ASSETS_BASE_PATH=/
API_BASE_PATH=
MEDIA_BASE_PATH=
REFERENCE_BASE_PATH=
HEALTH_BASE_PATH=
SYNCSERVER_BASE_PATH=
```

### environment 的两种正确写法

若希望七项共用 `/pictelier/` 前缀，七项都填 `pictelier` 即可；填写 `/pictelier/` 也会归一化成同样的前缀。下例只展示路径部分，合并到已有服务的 `environment` 中，保留密码、密钥等其他设置。

**映射格式（与第 2 节完整模板一致）：**

```yaml
environment:
  APP_BASE_PATH: "pictelier"    # 可选；主页、图标、manifest、Service Worker
  ASSETS_BASE_PATH: "pictelier" # 可选；JS/CSS，也可留空以跟随主页
  API_BASE_PATH: "pictelier"    # 可选；API 与 SSE
  MEDIA_BASE_PATH: "pictelier"  # 可选；图片、视频等媒体
  REFERENCE_BASE_PATH: "pictelier" # 可选；独立的供应商公网参考图
  HEALTH_BASE_PATH: "pictelier" # 可选；健康检查
  SYNCSERVER_BASE_PATH: "pictelier" # 可选；同步通道
```

**列表格式（已有 `environment` 全部采用 `- KEY=value` 时使用）：**

```yaml
environment:
  - APP_BASE_PATH=pictelier    # 可选；主页
  - ASSETS_BASE_PATH=pictelier # 可选；JS/CSS，也可写 ASSETS_BASE_PATH= 以跟随主页
  - API_BASE_PATH=pictelier    # 可选；API 与 SSE
  - MEDIA_BASE_PATH=pictelier  # 可选；媒体
  - REFERENCE_BASE_PATH=pictelier # 可选；独立的供应商公网参考图
  - HEALTH_BASE_PATH=pictelier # 可选；健康检查
  - SYNCSERVER_BASE_PATH=pictelier # 可选；同步通道
```

一个 `environment` 中只能选择一种格式，其他变量也必须使用相同格式。不要在已有的 `environment` 旁再添加第二个同名块。`- APP_BASE_PATH:/pictelier/` 不会给 `APP_BASE_PATH` 正确赋值；列表中应使用等号，映射中应使用冒号加空格。

以上两种正确配置得到的公开路径相同：

| 用途 | 路径 |
| --- | --- |
| 主页 | `/pictelier/` |
| JS/CSS | `/pictelier/assets/…` |
| API 与 SSE | `/pictelier/api/…` |
| 媒体 | `/pictelier/media/…` |
| 供应商公网参考图（临时签名） | `/pictelier/references/…` |
| 健康检查 | `/pictelier/health`、`/pictelier/health/` |
| 跨实例同步通道 | `/pictelier/syncserver` |
| PWA 配置、图标、Service Worker | `/pictelier/manifest.webmanifest`、`/pictelier/pwa-icon.svg`、`/pictelier/sw.js` |

前缀只允许字母、数字、下划线、短横线和路径分隔符；不能包含 `..`、查询参数、编码斜线或连续空路径段。五个后端前缀互相独立，未设置或留空都使用各自根路径，不继承主页前缀。修改 `REFERENCE_BASE_PATH` 后，网页中的公网访问地址须重新检测后保存。

修改后，在 1Panel 重新部署/重建容器；命令行等价操作：

```bash
docker compose up -d --force-recreate
```

**无需重新构建镜像；只重启旧容器不会读取新的 Compose 环境变量。** 这些路径与 1Panel 安全入口独立。

### 其他路径归属

- `sw.js`、`manifest.webmanifest`、`pwa-icon.svg`，以及 PWA 的 `start_url` / `scope` 继续跟随 `APP_BASE_PATH`。
- 图片编辑器动态 JS、入口 JS/CSS 和构建预加载文件跟随 `ASSETS_BASE_PATH`；不存在或错误的 assets 地址返回 404，不返回主页 HTML。
- 登录、任务、设置、使用码、公告、备份导入导出、下载接口和两类 SSE 都属于 `/api/`，统一跟随 `API_BASE_PATH`，无需另加下载或 SSE 前缀。
- 原图、遮罩、生成图片、缩略图、输入/输出视频及视频封面都属于 `/media/`，统一跟随 `MEDIA_BASE_PATH`；`uploads`、`masks`、`outputs` 和 `thumbs` 是媒体目录内部路径。
- 供应商读取参考图和遮罩，以及检测使用的临时图片，统一走独立的 `/references/`，跟随 `REFERENCE_BASE_PATH`。普通媒体访问继续要求登录，即使带上参考图签名也不会免登录。
- 外部供应商 URL、GitHub 链接、现有外部字体 CDN 和浏览器本地 `blob:` / `data:` 地址不加本应用前缀。

<a id="section-8"></a>

## 7. 推荐使用 Nginx 反代部署

**我们推荐使用 Nginx（或 OpenResty）反代部署，由反向代理统一提供域名和 HTTPS。**

> 仅提供作品且经反代连接的站点需要配置同步。已有站点直接看[被同步端怎么改](#sync-nginx)；内网直连应用端口或只接收作品时无需改动。

### 七项统一使用 /pictelier/ 前缀

第 6 节七项都填 `pictelier` 时，主页 `/pictelier/` 和通道 `/pictelier/syncserver` 共用一个 `location`。放在现有 `server` 中，已有同路径配置就直接修改，不重复添加：

```nginx
location ^~ /pictelier/ {
    # 末尾不加 /，完整保留 /pictelier/ 前缀。
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection $http_connection;
    proxy_set_header Upgrade $http_upgrade;
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
    # 默认累计上传 128 MiB，另留 multipart 和字段开销。
    client_max_body_size 160m;
    proxy_request_buffering off;
    # 保证 SSE 任务进度及时返回，媒体继续由应用鉴权。
    proxy_buffering off;
    proxy_cache off;
}
```

保留现有站点保护和内网访问限制。此块覆盖全部七项，普通请求不会被强制升级，无需再加同步块或 `rewrite`。

### 七项分别设置的路径示例

下面假设 Nginx 运行在 Docker 宿主机，应用映射到宿主机 `8787` 端口。先设置：

```dotenv
APP_PORT=8787
APP_BASE_PATH=pictelier
ASSETS_BASE_PATH=s
API_BASE_PATH=a
MEDIA_BASE_PATH=m
REFERENCE_BASE_PATH=r
HEALTH_BASE_PATH=h
SYNCSERVER_BASE_PATH=/s/
CORS_ORIGIN=https://image.example.com
```

将 `image.example.com` 替换为实际域名，`CORS_ORIGIN` 不包含路径。重新创建应用容器后，在域名现有的 `server { ... }` 中加入下面的配置。HTTPS 证书沿用站点配置。片段文件见 [`deploy/nginx.conf.example`](deploy/nginx.conf.example)。

```nginx
# 放入域名现有的 server 块；HTTPS 证书沿用站点配置。
# APP_BASE_PATH=pictelier
# ASSETS_BASE_PATH=s
# API_BASE_PATH=a  MEDIA_BASE_PATH=m  REFERENCE_BASE_PATH=r  HEALTH_BASE_PATH=h
# SYNCSERVER_BASE_PATH=/s/；被同步端另加 nginx-sync.conf.example，将匹配路径改为 /s/syncserver。
# APP_PORT=8787；proxy_pass 末尾不加 /，保留请求的完整路径。
location = /pictelier {
    return 301 /pictelier/;
}

# 主页照常开放：HEAD /pictelier/ 保留 X-Pictelier-Sync-Enabled（不含路径），配对和复连授权需要 Upgrade。
# 不要将同步通道的 allow/deny 套到整个主页。TRUSTED_PROXIES 只填应用实际连接的可信代理。
location ^~ /pictelier/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection $http_connection;
    proxy_set_header Upgrade $http_upgrade;
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
}

# 独立 JS/CSS 构建资源；留空 ASSETS_BASE_PATH 时资源随主页，此段无需单独添加。
# ASSETS_BASE_PATH=/ 时改为 location ^~ /assets/；不要去掉 assets 末尾段。
location ^~ /s/assets/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
}

# API、上传和 SSE 任务进度；普通 API 不强制 Upgrade。
location ^~ /a/api/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
    # 为默认 128 MiB 文件累计限制预留 multipart / 字段开销。
    client_max_body_size 160m;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
}

# 媒体仍由应用鉴权，不在代理层建立公共缓存。
location ^~ /m/media/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
    proxy_cache off;
}

# 独立公网参考图：应用验证临时签名；保留查询参数，不额外添加登录认证。
# REFERENCE_BASE_PATH 留空时改为 location ^~ /references/。
location ^~ /r/references/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
    proxy_cache off;
}

# 同时覆盖 /h/health 和 /h/health/；不存在的后缀由应用返回 404。
location /h/health {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_connect_timeout 300s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;
    proxy_cache off;
}
```

此例接收端填 `https://image.example.com/pictelier/`。被同步端还需按下节代理独立通道 `/s/syncserver`。

**每段 `proxy_pass` 末尾都不加 `/`，完整路径原样转发给应用。** 不同前缀需要匹配各自的 `location`；七项共用同一前缀时，可使用上一例中的单个 `location`。

若 `ASSETS_BASE_PATH` 留空，assets 随主页路径，不需要单独的 assets 段；填 `/` 时将资源段改为 `location ^~ /assets/`。后端五项留空时分别使用 `/api/`、`/media/`、`/references/`、`/health`、`/syncserver`。若主页也留空，则删除补斜线重定向，把主页段改成 `location /`，保留更具体的路径配置。

API 段关闭响应缓冲和缓存，确保 SSE 实时进度及时到达；不强制发送 `Connection: upgrade`。后端是 HTTP，不需要 `proxy_ssl_server_name`、`proxy_ssl_name`。默认 `client_max_body_size 160m` 给 128 MiB 文件累计上限预留 multipart 和字段开销；应用仍检查单文件 32 MiB 和累计 128 MiB，调整应用上限时也要调整代理上限。

<a id="sync-nginx"></a>

### 被同步端：Nginx / 1Panel OpenResty 怎么改

**只改提供作品的来源站点。** 来源端需开启 `ALLOW_SYNC_SOURCE=yes`。仅修改反代时，检查配置并重载 Nginx / OpenResty 即可，不用重建容器。修改了编排环境变量才需要重建容器。接收端无需新增入站端口。

**为什么「检查连接」成功，配对却提示「来源不支持专用加密通道」？** 检查连接只向主页发送 `HEAD`，读取同步开关。配对和复连还要在**同一个主页**发起 HTTP/1.1 `Upgrade: pictelier-sync-v2`，验证通过后才访问 `syncserver`。只改同步通道的反代，主页仍会拦住握手。

**1. 先检查主页。** 例如 `APP_BASE_PATH=pictelier`，改的是 `location ^~ /pictelier/`，不是补斜杠的 `location = /pictelier`。允许 `HEAD`，保留 `proxy_http_version 1.1;`。把原来的 `proxy_set_header Connection "";` **替换**为下面两行，不要同时保留旧行或重复添加：

```nginx
proxy_set_header Connection $http_connection;
proxy_set_header Upgrade $http_upgrade;
```

**2. 再核对同步通道。** 如果主页和同步服务共用 `pictelier` 前缀且由同一规则代理，或独立通道已正确透传升级，只改上面的主页即可。不要全局替换其他 `location` 中的 `Connection`，普通 API、SSE、静态资源等保持原样。

若通道独立且尚未配置，在同一个 `server` 中添加[同步专用规则](deploy/nginx-sync.conf.example)，替换旧同步规则。上游沿用主页配置，`proxy_pass` 末尾不加 `/`。`SYNCSERVER_BASE_PATH` 留空或填 `/` 用下例，填 `/s/` 就把首行改为 `location = /s/syncserver {`。

```nginx
location = /syncserver {
    # 可选：只允许指定接收端，取消注释前换成代理实际看到的内网 IP
    # if ($remote_addr != 192.168.1.23) { return 404; }
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Connection $http_connection;
    proxy_set_header Upgrade $http_upgrade;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

**保护范围**：仅允许必要的内网接收端访问同步服务，不要把通道白名单套到整个主页。`TRUSTED_PROXIES` 只信任应用实际看到的可信代理，不填接收端或任意网段；不要把共享网关当作接收端放行。保留原始 `Upgrade`、`X-Pictelier-Sync` 和双向数据流，不要写死 `websocket` 或注入登录凭据。代理不支持时改用受限内网直连，不要关闭全站鉴权。

**3. 验证。** 在 1Panel 检查配置，通过后重载 OpenResty。接收端仍只填主页（如 `https://image.example.com/pictelier/`）。未配对时，在来源端生成新码，30 秒内完成配对；已有有效配对时，直接尝试手动同步。

- **仍提示「来源不支持专用加密通道」**：核对双端版本、来源端识别到的局域网客户端地址，以及每一层代理是否都允许主页透传自定义升级请求。
- **提示「配对已保存，但无法访问同步服务」**：主页验证已通过。保留配对，检查实际通道路径和升级头。修好后先手动同步，按需重新开启定时同步。直接用浏览器打开通道返回 Nginx 风格的 `404` 属正常现象，不能用来判断配对是否成功。

### 反代资源 404 / 白屏检查

若 `location /pictelier/` 搭配 `proxy_pass http://127.0.0.1:8787/;` 会剥掉匹配的 `/pictelier/` 前缀。应改成 `proxy_pass http://127.0.0.1:8787;`，让应用收到完整路径。只修改 Nginx 的访问路径不会自动设置应用环境变量；浏览器地址栏里的子路径也不会自动填入这些变量。

例如访问 `/pictelier/`，页面却请求根路径 `/assets/index-….js`、`/manifest.webmanifest` 或 `/pwa-icon.svg` 并返回 404，应按顺序检查：

1. 在浏览器查看页面源码中的 `<base href="…">` 和 `app-base-path`、`assets-base-path` 等 meta。七项统一配置时，base 应为 `/pictelier/`，原有五个 meta 的值应为 `/pictelier`；参考图和同步通道路径不写入页面 meta。全部为空说明页面仍按默认根路径运行；只有 assets 为空也可能是显式配置了根路径 `/`，需对照实际设置。
2. 核对 Compose 写法：映射用 `APP_BASE_PATH: "pictelier"`，列表用 `- APP_BASE_PATH=pictelier`，不要使用冒号列表。修改后重新创建容器，单纯重启不能更新环境变量。
3. 核对 Nginx 的上游端口和路径：请求进入应用前必须保留已配置的前缀。七项共用前缀时可直接使用上面的单块示例；后端留空时须代理对应的根路径。
4. 在浏览器开发者工具的 Network 中核对入口 JS、CSS、动态加载的编辑器、manifest 和图标。JS/CSS 应返回对应资源，不能返回 404 或主页 HTML。修正后强制刷新页面；安装过旧 PWA 时，如仍加载旧内容，再注销该应用的旧 Service Worker 并重新打开。

使用第 2 节模板时，可在编排目录执行以下命令，只查看七项路径变量，避免把含密钥的全部环境变量贴到公开日志：

```bash
docker compose exec -T app node -e 'for (const k of ["APP_BASE_PATH","ASSETS_BASE_PATH","API_BASE_PATH","MEDIA_BASE_PATH","REFERENCE_BASE_PATH","HEALTH_BASE_PATH","SYNCSERVER_BASE_PATH"]) console.log(k + "=" + JSON.stringify(process.env[k] ?? ""))'
```

其中 `app` 是模板服务名；若自行修改过服务名，应使用实际名称。容器内变量正确但公开页面 meta 仍为空时，还要检查 Nginx 是否转发到了旧容器、错误的端口或其他编排实例。

### 修改前缀后无法登录：旧标签页仍请求 /api/auth/status

修改路径并重新创建容器后，已经打开的标签页可能仍运行修改前的页面和路径配置。服务端新页面正确，并不代表旧标签页已经更新。若新窗口正常、原窗口仍请求根路径，应优先检查原标签页及其缓存；仅凭这个现象不能断定是 Service Worker 导致。

以七项都设置为 `pictelier` 为例：

| 浏览器现场请求 | 判断 |
| --- | --- |
| `/api/auth/status` | 仍在使用旧的根路径；此配置下可能返回 404 |
| `/pictelier/api/auth/status` | 正确的登录状态接口；未登录时返回 200 和 `authenticated: false` 属于正常行为 |
| `/pictelier/api/auth/admin/login` | 点击管理员登录后应发出的 POST 请求 |

如果 `API_BASE_PATH` 本来就留空，`/api/auth/status` 则是正确地址；应按实际配置判断。

排查和恢复步骤：

1. 在**出问题的原标签页**打开 F12 → Network，清空已有请求记录，再刷新，避免把修改前保留的旧记录当成新请求。核对登录状态请求和点击登录后产生的 POST 请求。
2. 在这个标签页的 Console 执行下面的只读命令，检查当前运行页面的 API 前缀，而不是仅通过重新请求的“查看页面源代码”判断：

   ```javascript
   document.querySelector('meta[name="api-base-path"]')?.content
   ```

   本例应输出 `/pictelier`。若输出为空或旧值，说明这个标签页的路径配置尚未更新；若输出正确而新请求仍走旧路径，查看 Network 的 Initiator（发起程序）以定位来源。
3. 按 **Ctrl + Shift + R** 强制刷新，或关闭旧标签页后重新打开。也可使用无痕窗口对比是否仍出现相同请求。
4. 如果只有原窗口仍异常，在开发者工具中注销**本应用对应的**旧 Service Worker，并清理 Cache Storage 中本应用对应的缓存，再重新打开页面。此操作只针对应用缓存，不清空整个域名的站点数据，也不涉及服务器数据目录。
5. 全程使用同一个域名：`image.example.com` 与 `www.image.example.com` 是不同来源，浏览器会分别保存 Cookie、缓存及 Service Worker；不要在两个域名之间切换来判断同一次登录是否保留。

恢复后，确认 Network 中新产生的请求使用配置后的前缀；成功登录后，再确认后续登录状态接口返回 `authenticated: true`。仅看到主页或状态接口返回 200，不能作为已经登录成功的依据。

检查并重载：

```bash
nginx -t && nginx -s reload
```

1Panel/OpenResty 使用面板的配置检测、重载操作。

### 后端端口与可信代理

- 示例的宿主机端口与容器端口均为 `8787`；如自定义宿主机端口，请同步调整反向代理的上游端口。
- Nginx 在宿主机且只通过反代访问时，可以把编排端口映射改为 `127.0.0.1:${APP_PORT:-8787}:8787`，让后端仅监听本机。
- 如果 Nginx 也在容器中，`127.0.0.1` 指向 Nginx 容器自己，应改用共享 Docker 网络中的应用服务名和容器端口 `8787`，或实际可达的宿主机地址。
- `TRUSTED_PROXIES` 应填写应用实际看到的代理 IP/CIDR，Docker 转发下可能是网关地址，不能直接假定为 `127.0.0.1`；不确定时保持留空。

<a id="section-9"></a>

## 8. 上传限制与代理

- 上传大小按实际流式读取的字节累计检查，不只看请求头声明。
- 单次最多 32 个文件、16 个普通字段，普通字段上限为 1 MiB。
- 超限请求会被拒绝并清理本次附件；未完成上传不会产生可运行的残缺任务或错误扣费。
- `TRUSTED_PROXIES` 留空时，不采信请求中自行填写的 `X-Forwarded-For`。
- 使用代理时只配置真正的代理 IP/CIDR，不能填写 `*`、`true`、`0.0.0.0/0` 或 `::/0`。

<a id="section-10"></a>

## 9. 离线镜像（可选）

Release 中的 `pictelier-0.3.66.31-amd64.tar.gz` 是 **Linux amd64** 镜像，不适用于 ARM 主机；ARM 主机请使用源码 Docker 构建。

```bash
docker load -i pictelier-0.3.66.31-amd64.tar.gz
```

使用离线镜像时，将主编排的 `image` 和 `pull_policy` 改为下面内容；如果之前添加过 `build`，同时删除整个 `build` 块：

```yaml
image: pictelier:0.3.66.31
pull_policy: never
```

其他端口、环境变量和数据挂载照常填写，然后在 1Panel 创建/启动或执行 `docker compose up -d`。不要执行 `docker compose pull`，该镜像已经通过 `docker load` 导入本机。

<a id="section-11"></a>

## 10. 更新与数据备份

升级前先停止应用，备份整个持久化数据目录，并保留原 `.env`。供应商设置、使用码额度、历史任务和媒体文件都依赖原数据目录。

### 备份、覆盖恢复与合并

管理员可在本机或局域网内打开「设置 → 数据管理」。同一实例允许多台终端同时登录。读取备份列表、导出、恢复、合并时，服务器暂停提交和新派发；写入快照前等待在途操作结束。并发备份先到先得，后来的请求直接取消，不排队。维护结束后继续派发，原先的手动暂停接单仍保留。管理员可在等待框确认「强行停止」；最终提交阶段不允许打断。

- **完整或增量备份**：新备份用本机 `APP_SECRET` 加密清单，媒体文件和分卷索引中的文件信息并未加密。妥善保管备份目录，并另行保管密钥。旧版明文清单仍可读取。增量模式每次保存完整清单，首次生成基线，之后复用校验通过的整卷；有改动的卷重新写入，不能硬链接时也会重新写入。每个目录可独立恢复，移到别处时复制整个批次目录，不要原地编辑共享分卷。
- **覆盖恢复**：会替换本机任务、媒体、使用码、供应商和应用设置。先暂停接单并排空本机队列；恢复不会自动重发快照中的任务，明确未派发的预留额度会退回。已校验的相同本机媒体可直接复用。不导入其他实例的登录会话。
- **从备份合并**：选「读取备份 / 合并 → 合并作品」。使用其他密钥的加密包需在本次操作输入来源 `APP_SECRET`，不会替换本机密钥。只追加终态作品与使用码，保留本机配置及已有记录；不要选择「覆盖恢复」。旧版简易包不支持合并。

### 跨实例同步

> 来源地址经过反向代理？先看[被同步端 Nginx / OpenResty 配置](#sync-nginx)。从旧版本升级请先核对[两端版本和已保存地址](#release-0-3-66-31)。

**被同步端默认关闭**。仅在需要提供作品的来源实例中设置 `ALLOW_SYNC_SOURCE=yes`，或在编排的 `environment` 下填写 `ALLOW_SYNC_SOURCE: "yes"`，重新创建容器生效。只接受小写 `yes`；不填、留空、`YES`、`true`、`1` 都不启用。关闭时不开放同步通道，不能发码，旧授权也无法连接；本机仍可主动接收作品、查看和撤销旧授权。重新启用后尚未撤销的授权仍有效。仅修改此开关不改变身份指纹。

启用被同步端后，使用码用户的作品列表上方会显示红色隐私提醒，即使尚未配对也会显示。页底按开始时间列出涉及使用码作品的**定时同步时段**，重复项合并，跨午夜标注「次日」。**这些时段不限制已获授权的手动同步。** 尚未配对的码及仅管理员作品的授权不计入。暂停时保留时段并标注暂停状态。这里不会显示对端信息。管理员界面不显示这条提醒。

在两端各自登录本机管理页面，打开「设置 → 数据管理 → 跨实例同步」。实例之间不再使用管理员码，不获取网页会话。请使用可信的管理网络或 HTTPS 操作页面，避免配对码被他人看到。

**同步总上传限速**：在提供作品的一端进入「发码与授权」。新装和升级后未设置的实例默认 **5 MiB/s**（5,242,880 字节/秒），所有接收端、清单、媒体及补传共用；普通网页下载与控制心跳不计入。管理员可填 0.001–1024 MiB/s，明确填 0 才不限速。保存后当前发送也会调整，无需重启或重新配对。

**提交前断线**：接收端在同一任务内有限重连，重新验证身份、授权和清单。双方均支持 .31 续传时，核对清单摘要后按字节续传，完成后仍校验整个文件。旧端可能重发清单并从头补传未完成的单个文件。清单变化、授权失效、摘要错误或提交结果不明确时不自动重放。任务结束、服务重启后不保留临时续传状态。

**失败任务**：双方支持本次修订后，只同步可识别的 HTTP、网络或服务商错误码，不同步原始报错正文。再次同步可补齐来源、任务和归属一致的旧空白报错，不覆盖已有诊断。

1. 在接收端「接收作品」选择三个槽位之一，只填**被同步端主页地址**（含 `APP_BASE_PATH`，不加 `/api` 或 `/syncserver`）。例如 `APP_BASE_PATH=web` 时填 `http://192.168.1.20:8787/web/`，留空时填 `http://192.168.1.20:8787/`。域名默认使用 HTTPS。可先点「检查连接」，无需配对码，只查看对方是否启用同步。
2. 在被同步端（来源端）「发码与授权」设置作品范围和定时同步时段，再生成 16 位一次性配对码（大小写字母和数字，排除 `0oO1iIlLq9g47`）。区分大小写，**30 秒内完成配对**。成功使用、重新生成、手动作废、尝试次数用尽或服务重启后失效。核对「本码授权」，只发给可信的接收端。修改选项不会改变已生成的码或已有授权，需要重新发码并配对；如需立即停止旧授权，请先撤销。
3. 接收端输入配对码。首次配对验证成功后，接收端立即检查实际同步通道，**不传输作品**。以后每次手动或定时同步复连时，也会在主页验证通过后检查通道。核对来源指纹和授权范围后，再点「手动同步」或单独设置「定时同步」并保存计划。新槽位默认关闭定时同步。更换地址、槽位或作品范围需重新配对；改时段、自动权限、开关或间隔不需要新码。
4. 来源端在「发码与授权 → 已授权的接收端」选择「修改同步时段」或「不允许自动同步」。每天 1 分钟至 12 小时，可跨夜，仅限定时开始。禁用自动同步不打断当前传输，不影响手动请求。接收端在空闲轮询或连接时更新策略、撤销自动预约并通知管理员；断网期间仍由来源端把关。恢复允许后，须由接收端重新开启计划。
4. 来源端可以按接收端指纹和槽位撤销授权；发送时也可选择「撤销授权并中断发送」。停止尚未进入最终提交的传输，不回滚已提交作品。「清空槽位」只移除本机授权和计划，不联系来源端，不删除作品。
5. 在「发码与授权」或发送进度页点 **暂停被同步**，只拦截新传输，已开始的同步照常完成，授权不变，重启后仍暂停。点「恢复被同步」后可重新发起。两端在配对及后续连接中交换应用版本，槽位和授权列表显示最近收到的对端版本。
6. 接收端管理员可在顶栏的 **信封** 中查看站内信。授权失效会停用槽位；来源关闭同步、暂停或主页暂时无法连接时保留授权和定时计划，恢复后可重试。上述问题在同一槽位未解决前不重复发信。可单条或全部标为已读。还可逐封删除或删除全部已读，批量删除不影响未读消息。站内信仅本机管理员可见，不随备份或同步传出。

**主页验证通过，但 `syncserver` 不可达**：有效配对保留，接收端关闭该槽位的定时同步，取消该槽位的定时预约和手动等待。两端各生成一封仅管理员可见的站内信；同一对实例的同一次故障，不会因标为已读、重试或重启而重复发信。修复后先试「手动同步」，再按需重新开启定时同步，**定时不会自动恢复**。

**升级与指纹**：首次使用生成 Ed25519 身份密钥，双方固定对方公钥的 SHA-256 指纹，每次连接都核对签名及授权。升级镜像、修改编排、重建容器或更改管理员密码不会改变身份，前提是挂载原数据库所在目录（`APP_DATA_DIR`，容器内 `/app/data`）且沿用原 `APP_SECRET`。密钥解不开时不会自动替换，先检查挂载和密钥。换用空数据库、清空全部数据后会建立新身份。指纹不符或授权失效时拒绝连接，核对后重新配对。身份私钥和授权加密存放，不随应用备份导入导出，覆盖恢复保留本机身份。不要将原始数据卷连同密钥克隆给另一个运行中的实例。

**时间规则与预约单（UTC 调度，本地时区显示）**

- 每日时段按 UTC 固定，网页按浏览器时区显示和录入，Windows 桌面跟随系统时区。夏令时切换会改变显示的本地时刻。旧授权保留原有同步时段，不需要调整数据库。使用流水按北京时间划分统计日的规则不变。
- 选中已配对的接收槽位可查看发送端时段、当前生效的本机计划和下次执行时间。「刷新时段」只查询发送端策略，不下载作品。编辑中的计划标为「待保存」；保存后才生效。
- 进度栏显示本机收发方向及对方短指纹。发送时详情里的「对方接收槽位」是接收方保存连接的位置，不代表发送通道。重连会等待旧连接释放并重新校验清单；同一轮中已校验的文件无需重传，旧版已失败的传输须重新发起。

- **手动同步**：使用当前已保存的有效配对，不受每日时段限制。不会保存未提交的计划、重置定时周期或替换定时预约。来源端仍须已开启、未暂停且授权有效；作品范围与定时同步相同。
- **手动同步后的 15 分钟间隔**：仅手动成功、成功增量保存或提交结果待确认时开始，失败、中止、丢弃和忙等不新增冷却。多个槽位共用这一限制；切换槽位、开关定时计划、正常重启或重新配对均不会提前解锁。
- **定时任务顺延**：等待满 15 分钟不会重置定时周期。期间到期的定时任务会顺延到间隔结束；若届时已不在定时时段内，则等到下次开放。例如时段为 `01:00–02:00`，手动同步在 01:50 结束，01:55 到期的定时任务最早要等到 02:05，此时已过允许时段，因此顺延到次日 01:00。02:05 起可再次手动同步。
- **来源端定时段**：默认 `01:00–02:00`。每份授权每天 1 分钟至 12 小时，起止不能相同，支持跨午夜，含开始、不含结束。例如时段为 `23:00–02:00`，凌晨 02:00 到期的定时任务会预约到当晚 23:00。已经开始的传输不会因时段结束被打断。请保持两台主机时钟准确。
- **接收端定间隔**：按小时（小时和分钟合计 15 分钟至 8760 小时，如 0 小时 15 分钟）或按天（1–365 整天）。启用或变更间隔后，保存时重新计算下次计划；实际开始定时同步后重新计时。修改或关闭计划会取消原定时预约，保留独立的手动等待单。不必重新配对，也不能借此改变来源端时段或作品范围。
- **先让生成任务完成**：来源端有上传、排队、执行中或下载中的任务时，接收端约每 20 秒重试。手动请求独立等待，最长 30 分钟。定时请求则在满 30 分钟、下一周期到期或定时时段结束时放弃本次，以最早者为准。例如每 15 分钟同步，01:00 开始忙等，01:15 就放弃旧的定时请求，不关闭后续计划。
- **等待与预约**：时段外到期的定时任务合并预约到下一次开放。一个槽位可同时有一张定时预约单和一张手动等待单。等待时不锁定双方，不提前传输。关闭浏览器或重启主控不丢单，也不延长等待期限。服务器约每 5 秒检查一次，到点依次执行，本机维护时等到空闲；错过整个定时时段则顺延到下次开放，不连续补跑。
- 在主控端「接收作品」或管理员维护等待页点「撤销预约单」，开始前随时可撤，仅取消这一单，不关闭后续定时计划。清空槽位或成功重新配对会清除该槽旧预约。预约不是传输成功的保证：来源离线、忙碌或授权失效时请核对结果后重试或重新配对。

双方应更新至支持增量传输的版本。先比对清单，按原始实例和任务编号跳过重复作品，输入图和输出图按 SHA-256 与字节数校验。相同文件只传一份，已校验的本机文件和本批文件可用硬链接复用，媒体记录、权限和路径各自独立。

接收端可在提交前选择以下三种方式停止，均需二次确认，且不影响之前已入库的作品和下次定时计划：

- **增量保存并停止**：已收齐且通过校验的作品连同对应使用码直接入库。未收齐的作品不入库，不保留半个文件或私有断点。下一次同步只补缺少的内容。
- **丢弃本次下载**：清理本轮全部下载，包括已校验但尚未入库的作品，等待发送端取消回执。清理失败和未收到回执会分别提示。下次同步仍可取回这些作品。
- **紧急中断并清除本次下载**：仅在同步卡住时使用。立即中断传输，清理本轮下载，不保存已校验但尚未入库的作品。发送端的「紧急中断发送」不会删除来源文件。

**连接与授权**：接收端向主页发送 `HEAD`（如 `HEAD /web/`），同步相关响应头只给出协议标志和 `X-Pictelier-Sync-Enabled: yes/no`，不含通道路径。配对在同一主页路径发起 HTTP/1.1 `Upgrade: pictelier-sync-v2`。每个新配对码使用独立的 16 字节随机盐，由 scrypt 派生密钥完成 TLS 1.3 PSK 验证，不传明码或可复用的哈希。手动和定时同步复连时先在主页验证原配对密钥与身份。

只有验证成功后，来源端才在加密连接中下发当前同源通道路径和短时一次性通行证明。凭证有效才能读取通道状态或升级传输；作品只经该通道传输，不回退到 API。两端仍使用 `Pictelier-Sync/2`，校验局域网访问权限和绑定当前 TLS 连接的签名；外层 HTTPS 仍验证证书。供应商配置、API 密钥、代理、全局设置和管理日志不传输。

默认**仅管理员作品**。只有来源端在发码前开启「同时同步使用码用户作品」，才会额外发送相关使用码本身、提示词、参考图和生成结果。接收端不能指定或扩大范围。系统分别保留管理员归属与各使用码归属；新码默认停用且没有本机节点授权。遇到与本机不同身份的重复登录码会中止，不自动合并两个身份。重复同步按来源和原始记录 ID 跳过已导入作品，不镜像后续修改或删除，不叠加额度。此选项与画廊的「显示使用码」无关。

**从 `.28` 跨版本升级**：除[核对主页地址](#release-0-3-66-31)外，先检查来源端授权，尤其是涉及使用码作品的授权。不接受全天手动同步时，请先暂停被同步或撤销对应授权。未标明类型的旧预约仍受定时时段限制。已失效的授权不会恢复。管理页面与管理接口仅展示指纹前后各 8 位，实例间仍校验完整指纹。

同步时双方显示相同的同步编号，分别锁定提交和派发。正在运行的任务先收尾，排队任务留在原实例。提交前断联且无法恢复时会取消并清理；若最终回执丢失，接收端可能已合并，应先核对两端日志。失联时发送端在最后一次有效心跳后约 30 秒释放会话。不要把管理码或密钥放进地址。开发复核：构建服务端后运行 `npm run check:maintenance`。

应用会在启动及备份恢复后自动检查历史输入图；新上传的输入图也参与去重。内容完全相同的输入图通过硬链接共享磁盘存储，各任务的图片 ID、路径、权限、顺序及遮罩关联保持不变，最后一个引用删除后释放存储空间。数据目录的文件系统需支持硬链接；不支持时保留原有独立文件。

### 数据目录写权限

容器入口先准备专用数据目录的属主和属主读写权限，再降为 UID/GID 1000 启动应用，包括 SQLite 数据库、`app.db-wal`、`app.db-shm`、媒体和备份文件。该过程不改写文件内容，不跟随符号链接，也不跨文件系统遍历。首次部署保留模板中的入口、安全设置及 `cap_add` 即可，无需手动修改权限。

出现 `SQLITE_READONLY` 或 `EACCES` 时，先在 1Panel 确认 `/app/data` 挂载为读写，并核对实际宿主机路径。只读文件系统需先恢复可写；NFS 等存储若禁止容器修改属主，应由存储管理员将专用目录及文件准备为 UID/GID 1000 可读写，再以 `user: "1000:1000"` 运行。显式设置非 root 用户会跳过自动权限修复。数据目录应直接挂载真实目录，目录内指向外部的符号链接不会被修复。

- GHCR 镜像升级：修改 `image` 中的版本标签，执行 `docker compose pull app`，再执行 `docker compose up -d`；1Panel 等价操作为拉取镜像并重新部署编排。
- 源码构建升级：更新源码后，使用第 5 节相同的两个 `-f` 文件重新构建并启动。
- 离线镜像升级：导入新镜像，修改 `image` 标签后重新部署。
- 只改环境变量：重新创建容器，不需要重新构建镜像。
- 继续使用相同的 `APP_SECRET`、管理员密码和数据挂载；不要删除数据卷或对旧部署执行 `down -v`。
- GHCR 和离线镜像中的应用均使用 UID/GID 1000；启动阶段自动准备专用数据目录的写权限。

<a id="section-12"></a>

## 11. 常见问题

- **1Panel 找不到 Dockerfile**：检查 `APP_SOURCE_DIR` 是否为绝对源码根目录，而不是 `deploy/` 或编排自身目录。
- **要求设置 APP_SECRET / ADMIN_PASSWORD**：环境变量未保存或 `.env` 不在编排读取位置，填写后重新部署。
- **路径变量填写了却不生效**：检查是否误写成 `- APP_BASE_PATH:/路径/`；列表应使用 `=`，映射应使用 `: ` 且不加 `-`。按第 6 节改正后重新创建容器。
- **改前缀后 404**：分别核对七项参数和对应的 Nginx `location`，确认代理未剥掉前缀；网页入口只跟随 `APP_BASE_PATH`。公网参考图还需重新检测后保存。
- **主页白屏，JS/CSS、manifest 或图标请求到了域名根路径**：按第 7 节检查页面 base/meta、容器环境变量和代理路径；确认没有沿用剥离子路径的旧 `proxy_pass`，也没有转发到旧容器。
- **改前缀后无法登录，F12 仍请求 `/api/auth/status`**：先按实际 `API_BASE_PATH` 判断地址；若应带前缀，按第 7 节检查原标签页的 meta 和新请求记录，强制刷新或用无痕窗口对比，必要时仅清理本应用的 Service Worker 和缓存。
- **健康检查失败**：检查容器日志；编排里的健康检查已经跟随 `HEALTH_BASE_PATH`，不要改回固定 `/health`。
- **上传出现 413**：同时检查应用的单文件/累计上限及反向代理请求体上限。
- **EACCES / SQLITE_READONLY / 图片保存失败**：按第 10 节检查 `/app/data` 是否读写挂载，以及整个数据目录的属主和写权限。数据库、WAL/SHM 文件及所在目录均须可写。
- **镜像拉取失败**：确认域名为 `ghcr.io`，账号与仓库全小写，标签正确，服务器能访问 GHCR；也可使用 Release 离线镜像，先 `docker load`，改成本地镜像名和 `pull_policy: never`。

<a id="section-13"></a>

## 许可证与来源

绘坊 采用 [GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)。上游代码原有的 `Copyright (c) 2026 CookSleep` 和完整 MIT 许可文本保留在 [NOTICE](NOTICE) 中。

- 原始项目：[CookSleep/gpt_image_playground](https://github.com/CookSleep/gpt_image_playground)
- 0.3.66 基线：XianYuDaXian fork，提交 `0477e08e8328652cfdfaf66c463970e626a9ff69`
- 当前维护：[EttijBaqaee/pictelier](https://github.com/EttijBaqaee/pictelier)

<a id="section-14"></a>

## 隐私政策

本项目未内置用户行为分析、广告追踪或向项目作者回传用户数据的功能，不会为统计或遥测目的主动上报 API 密钥、提示词、图片及任务记录。

程序会主动连接 GitHub 查询公开版本信息，此类请求不包含上述应用数据。Noto Sans SC 与 Maple Mono 字体按 SIL Open Font License 1.1 随项目本地提供，页面不再向第三方字体服务请求资源。

当使用者提交生成任务、查询余额或使用其他联网功能时，应用会按配置向相应供应商及其配套服务发送完成操作所必需的数据，包括提示词、参考图片、请求参数和认证信息。这些数据的处理方式受对应服务的隐私政策约束。

任务记录和媒体文件保存在部署服务器，部分界面偏好与草稿保存在浏览器本地。自行部署时，数据和访问权限由部署者管理；使用他人部署的实例时，应同时了解该实例运营者的数据处理规则。

<a id="section-15"></a>

## 免责声明

1. **软件按现状提供**

   本项目不对功能完整性、运行稳定性、安全性或特定用途的适用性作出保证。代码可能存在尚未发现的错误、漏洞或兼容性问题，使用者应结合自身需求评估后使用。

2. **使用与部署责任**

   使用者应自行管理部署环境、访问权限、API 密钥及数据备份，并承担配置、运行和维护产生的风险。在适用法律允许的范围内，作者及贡献者不对使用或无法使用本项目造成的数据丢失、服务中断、费用支出及其他损失承担责任。

3. **第三方服务与费用**

   本项目可连接第三方模型接口、中转服务及其他外部资源。其可用性、生成效果、内容政策、计费和退款规则由相应服务提供方决定。本项目不保证第三方请求必然成功，也不保证失败请求不会产生费用。使用前请自行核实供应商规则并合理设置额度。

4. **内容与知识产权**

   使用者应确保其上传、输入、生成、保存及传播的内容具有合法来源和必要授权，并遵守适用法律及第三方服务条款。不得利用本项目侵犯他人的著作权、商标权、肖像权、隐私权或其他合法权益。生成结果可能存在错误或权利争议，公开发布或商业使用前应自行审查。

5. **数据与隐私**

   参考图片、提示词及其他请求数据可能被发送至使用者配置的第三方服务。使用者应自行了解相关服务的数据处理政策，并履行必要的告知、授权和保护义务。开启参考图 URL 功能时，还应评估临时链接的访问范围，妥善保护敏感信息。

6. **开源许可与第三方组件**

   本项目采用 GNU Affero General Public License v3.0（AGPL-3.0），具体权利与义务以仓库中的 [LICENSE](LICENSE) 为准。分发、修改或通过网络提供修改版本服务时，应履行适用的源码提供、版权声明保留等义务。第三方依赖及上游代码仍受各自许可证约束，相关声明应按要求保留。

7. **修改版本与关联关系**

   第三方基于本项目制作的修改版本、部署服务、商业产品或宣传内容，由其提供者自行负责。除非获得明确授权，不得以作者或贡献者的名义作出承诺、提供担保，或暗示其对相关产品、服务及使用行为作出认可。

8. **声明的适用范围**

   本声明用于说明使用风险及责任边界，不替代项目许可证，也不限制许可证已经授予的权利。责任排除与限制以适用法律允许的范围为限，依法不得排除或限制的责任不受本声明影响。

使用前，请阅读本声明、项目许可证及所连接服务的相关条款，并根据自身情况采取必要的数据保护、费用控制和内容审查措施。
