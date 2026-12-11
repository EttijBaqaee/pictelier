## 本次更新

- **火山方舟 / BytePlus Seedream**：新增 Seedream 5.5、5.0 Pro 协议适配，支持文生图、单图和多图参考图；可选择 Base64 或公网 URL 提交参考图。沿用现有尺寸设置，默认关闭水印，5.0 Pro 可选择标准或快速生成。
- **OpenAI Completions 生图**：新增 `/v1/chat/completions` 协议，支持文生图、单图和多图参考图，并解析消息中的 Base64、Markdown 图片及图片链接。该协议无需额外开启“返回 Base64 图片数据”。
- **协议列表调整**：统一接口名称和顺序，选中项及下拉选项在空间不足时自动换行，适配手机窄屏。
- **模型预设补全**：选择 Seedream 协议后，已保存模型中不含 `seedream` 时补充 `dola-seedream-5-5-261028` 和 `dola-seedream-5-0-pro-260628`；启用 Grok 兼容模式且没有包含 `grok` 的模型时，补充 `grok-imagine-image-2.0`，避免重复添加。Seedream 不预填 API 地址。
- **运行镜像精简**：继续复用必要运行依赖，保持精简运行层，移除构建缓存及开发残留。

## 升级

继续使用原数据目录、原 `APP_SECRET` 和原管理员码。已有供应商配置保留，新协议在网页的“API 配置”中选择。

Seedream 和 Completions 不支持独立遮罩或标注层；需要标记编辑时，请将标记画入参考图并通过提示词说明。

## 部署

镜像平台为 **Linux amd64**。

在线镜像：`ghcr.io/ettijbaqaee/pictelier:0.3.66.22`，`latest` 随本次正式发布更新。

在线部署使用 `docker-compose.yml`。离线部署导入 `pictelier-0.3.66.22-amd64.tar.gz` 后使用 `docker-compose.offline.yml`，本地镜像名为 `pictelier:0.3.66.22`。

源码包：`pictelier-0.3.66.22-source.tar.gz`。
