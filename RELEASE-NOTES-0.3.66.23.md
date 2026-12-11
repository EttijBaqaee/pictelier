## 本次更新

- **服务商分组**：API 配置改为“服务商类型 → API 接口”两级选择，分为 OpenAI 兼容接口、xAI、字节跳动/BytePlus 和其他协议。xAI 包含图片与视频接口，已有配置自动归类。
- **8K 尺寸**：按比例尺寸新增 8K 档位，选中时显示红色提醒“慎用！除非你确认模型真的支持！”。1K、2K、4K 档位沿用原来的尺寸规则。
- **模型预设补全**：OpenAI 兼容接口默认选择 Images；仅在 Images 下、当前及已保存模型均不含 `gpt` 时补充 `gpt-image-2`，不重复添加。
- **xAI 图片选项**：进入 xAI Images 时自动开启 2K 和单参考图附加空白图；已保存的手动关闭状态继续保留。空白图功能兼容直接上传和公网参考图。
- **配置保留**：保留 GPT 图像扩展能力、生成区扩展参数和各接口的专属设置；手机端服务商与接口名称自动换行。

## 升级

继续使用原数据目录、原 `APP_SECRET` 和原管理员码。已有供应商配置按原接口自动归类，无需重新添加。

## 部署

镜像平台为 **Linux amd64**。

在线镜像：`ghcr.io/ettijbaqaee/pictelier:0.3.66.23`，`latest` 随本次正式发布更新。

在线部署使用 `docker-compose.yml`。离线部署导入 `pictelier-0.3.66.23-amd64.tar.gz` 后使用 `docker-compose.offline.yml`，本地镜像名为 `pictelier:0.3.66.23`。

源码包：`pictelier-0.3.66.23-source.tar.gz`。
