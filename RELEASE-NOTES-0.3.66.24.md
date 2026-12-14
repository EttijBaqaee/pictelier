## 本次更新

- **Google Gemini 原生接口**。在“设置 → API 配置”中选择“谷歌 / Google”，即可通过 Gemini API 使用文生图、单图和多图编辑。参考图默认使用 Base64，也可选择公网 URL。
- **Gemini 模型预设**。切换到 Google 时，若当前模型 ID 和已保存模型均不含 `gemini`，自动补充 `gemini-nano-banana-3`。匹配时忽略大小写，保留已有自定义模型。
- **Gemini 尺寸与结果**。按比例选择 1K、2K、4K 或 8K 时，预览会显示提交给模型的档位与比例。任务卡片和详情显示返回图片的实际尺寸与格式。可用档位取决于上游模型。
- **Completions 尺寸修复**。文生图和参考图编辑都会提交所选的 `size`，自动尺寸使用 `auto`。实际分辨率由上游决定。
- **供应商标签**。节点列表统一用“图片”或“视频”标识用途，具体协议可在 API 配置中查看。

## 升级

保留原数据目录、`APP_SECRET` 和管理员码。已有供应商继续使用原接口。如需使用 Gemini 原生接口，请在“设置 → API 配置”中新增 Google 节点。

## 部署

- **在线部署**使用 `docker-compose.yml`，镜像为 `ghcr.io/ettijbaqaee/pictelier:0.3.66.24`。
- **离线部署**先导入 `pictelier-0.3.66.24-amd64.tar.gz`，再使用 `docker-compose.offline.yml` 启动本地镜像 `pictelier:0.3.66.24`。
- **源码包**为 `pictelier-0.3.66.24-source.tar.gz`。预构建镜像适用于 Linux amd64。
