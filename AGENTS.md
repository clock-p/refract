# bloxweb

共享 TypeScript 同时服务 Web、Node 与 Roblox。共享原语的定义及宿主限制见 [数学与宿主入口](packages/platform-math/README.md)。编译器依赖单一作者源码，禁止在包内另建 marker 或计数库副本。宿主实现留在绑定边界。

改动包内运行 npm ci --install-links 和 npm test。改动编译器或 runtime 时额外验证真实 rbxtsc 产物、Lune 字节与 JS 输出，插件解析 warning 视作失败。入口与顺序见 [编译器](packages/compiler/README.md)。
