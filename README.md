# PureTalk Kernel

面向 PureTalk Harness 鸿蒙 arm64 客户端的第三方 DeepSeek Harness 适配包。请在 Releases 下载 .ptk，从支持此仓库签名的客户端设置中导入。下次冷启动试运行，保留内置内核供恢复。源码压缩包无法导入。

每天北京时间 10:23 计划检查 npm @deepseek-ai/dsh 的 latest，与 [上游发布](https://github.com/deepseek-ai/deepseek-harness/releases) 标签交叉核对。main 推送或手动运行 Actions 也会检查，已发布的版本跳过。支持 0.[34].x 正式版和 rc。新版本沿用锁文件解析依赖，校验 npm 完整性，应用移动端补丁，在 Windows 上解压并运行模拟模型测试。独立发布任务检查归档，用 PTK_SIGNING_KEY 签名并核对 public.der.b64。请严格限制仓库写权限，尤其是工作流和签名脚本的修改权限。

客户端内置 Node 24.20.0 低于上游声明的最低 24.22.3，桌面测试无法保证真机兼容。原生库随 HAP 提供，跨小版本、引擎要求或系统扩展版本变化需要人工检查，必要时更新 HAP。适配或测试失败时请检查 Actions 日志。第三方许可随 runtime/compat、runtime/vendor 与各 npm 包保留。
