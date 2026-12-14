# 可选的 Worker 后端

使用离线文件或 Python 服务均可跳过此步骤。仓库只附带部署模板，没有可直接使用的远端数据库或站点口令。

## 本地构建

使用 Node.js 22 或更新版本及 npm，在仓库根目录执行以下命令。

```sh
cd v2-cloud
npm ci
npm test
npm run build
```

构建命令使用 `wrangler deploy --dry-run`，只检查打包和静态资源绑定。它读取 [wrangler.example.jsonc](../v2-cloud/wrangler.example.jsonc)，不会发布服务。

## 配置自己的环境

1. 在 `v2-cloud` 下把 `wrangler.example.jsonc` 复制为 `wrangler.jsonc`。这个本地配置文件已被 Git 忽略。
2. 选用独立的 Worker 名称和 D1 数据库。在配置里更新数据库名称及全零占位 ID，绑定名保留 `DB`。用 [schema.sql](../v2-cloud/schema.sql) 初始化自己的数据库。
3. 保留静态资源目录 `../web`、绑定名 `ASSETS` 和 `run_worker_first` 的 `true` 设置。Worker 按 `web/banks/catalog.json` 筛选示例题库，所有请求先经过 Worker。只把可公开的文件放到静态资源目录中。
4. 用本地 `.dev.vars` 或托管环境的密钥管理功能设置 `ACCESS_PASSCODE`，使用随机、无空格的可打印 ASCII 字符。不要把口令写入示例配置或提交到仓库。
5. 本地模拟时可运行 `npx wrangler d1 execute DB --local --file=schema.sql`，再执行 `npm run dev`。访问终端显示的本机地址，用两个浏览器分别测试上传和拉取。

未设置站点口令时，Worker 仍可返回公开示例题，进度同步和统计接口关闭。前端默认只连接当前站点。共享部署前应另外评估用户隔离、请求日志、访问频率限制和数据保留需求。
