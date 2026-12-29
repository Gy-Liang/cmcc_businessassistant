// 在同一个 Node 进程里加载全部测试文件，避免某些受限环境无法用
// `node --test` 启动子进程。Node 的测试运行器会根据断言结果设置退出码。
import "./store.test.mjs";
import "./ordered-services.test.mjs";
import "./account-service.test.mjs";
import "./http.test.mjs";
