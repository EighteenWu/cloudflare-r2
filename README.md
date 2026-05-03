# Cloudflare R2 File Share

一个基于 Cloudflare Workers + R2 的轻量文件分享站点。

- `/`：公开下载页，只展示文件、复制链接和下载按钮。
- `/admin`：管理页，需要 `UPLOAD_TOKEN` 登录后上传、删除文件。
- `/files/<key>`：公开下载地址，支持普通下载和 HTTP Range 断点请求。
- 上传进度使用 `XMLHttpRequest` 上传事件实时更新。
- 支持系统、浅色、深色三种主题，默认跟随系统。

## 技术栈

- Cloudflare Workers
- Cloudflare R2
- TypeScript
- 原生 HTML/CSS/JavaScript

## 本地开发

```powershell
npm install
Copy-Item .dev.vars.example .dev.vars
npm run dev
```

打开：

- 公开页：`http://127.0.0.1:8787/`
- 管理页：`http://127.0.0.1:8787/admin`

本地测试前请把 `.dev.vars` 里的 `UPLOAD_TOKEN` 改成自己的值。

## 部署

1. 登录 Cloudflare：

```powershell
npx wrangler login
npx wrangler whoami
```

2. 创建 R2 bucket：

```powershell
npx wrangler r2 bucket create r2-file-share-files
```

如果你修改了 `wrangler.jsonc` 里的 `bucket_name`，这里也要使用同一个名称。

3. 设置生产上传密钥：

```powershell
npx wrangler secret put UPLOAD_TOKEN
```

4. 部署：

```powershell
npm run deploy
```

## 自定义域名

如果要使用自己的下载域名，在 `wrangler.jsonc` 中加入类似配置：

```jsonc
{
  "vars": {
    "MAX_UPLOAD_BYTES": "104857600",
    "PUBLIC_DOWNLOAD_BASE_URL": "https://files.example.com"
  },
  "routes": [
    {
      "pattern": "files.example.com",
      "zone_name": "example.com",
      "custom_domain": true
    }
  ]
}
```

`PUBLIC_DOWNLOAD_BASE_URL` 用来控制复制出来的下载链接域名。如果不配置，会使用当前访问 Worker 的域名。

## 配置项

- `UPLOAD_TOKEN`：上传、删除和管理列表接口的密钥。必须通过 `.dev.vars` 或 `wrangler secret put` 设置，不要提交到仓库。
- `MAX_UPLOAD_BYTES`：单文件上传大小限制，默认 `104857600`，约 100MB。
- `FILES`：R2 bucket binding 名称，源码中使用 `env.FILES`。

## 安全说明

- 不要提交 `.dev.vars`、`.env` 或任何真实 token。
- 下载链接默认公开，拿到链接的人可以下载。
- 管理页认证是简单 Bearer token，适合个人或小团队文件分享；公开大规模服务前建议接入 Cloudflare Access、Turnstile、限流或更完整的权限系统。

## License

MIT
