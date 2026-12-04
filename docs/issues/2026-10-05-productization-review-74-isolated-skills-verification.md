# Review 74：R2 技能检查脚本的隔离与准确证据

root实际读取`.agents/skills/publish-review/SKILL.md`：已明确agent仅到propose、禁止approve/activate/rollback，技能文本本身已修。第二轮R2还要求`scripts/e2e-verify-skills.js`断言同步更新；当前脚本不读取技能规则，硬编码4174与工作区dataapi.sqlite，并直接改既有账号、签发token、操作既有customer-balances。root未运行它，不能把此作为安全验收命令。

DeepSeek V4.1 Flash负责此独立脚本包，不改auth/provider/core/CLI/Store/package/前端。root身份基础99/99已通过，整合G3仍未完成。

## 范围

仅`scripts/e2e-verify-skills.js`、必要新`scripts/lib/skills-verification.js`、专用`tests/skills-verification/**`、issues证据；读取现有技能文件，不改其规则。当前其他代理core/backup/MySQL改动不得覆盖。

## 必须完成

1. 默认运行创建本次独有workspace、SQLite库和自有测试server动态回环端口，随机测试API/账号，不接已有4174，不打开真实工作区dataapi.sqlite、不改已有workspace定义/锁/账号。CLI cwd/--workspace均指向测试workspace，绝对cli脚本路径；并发两运行互不干扰。所有spawn/fetch/close有总期限和finally收尾，非零失败、无秘密原文日志。
2. 明确测试fixture：adapter可通过依赖注入提供本次样本，不在生产mock注册入口，不宣称真实业务库或企业试点。需要真实PG的验证另有harness，本脚本只证明四个技能的隔离行为。测试账号用明确fixture名称，避免虚构真实人员/团队证据。
3. publish-review阶段实际读取SKILL.md并验证agent边界。模拟作者仅propose并释放锁；后续approval/activation若用于验证平台权限，只能明示隔离测试中不同human-reviewer/admin actor的模拟，不写“agent完成审批发布”。证明自审批拒绝、不同reviewer授权，保留消费与参数保密检查。不能依据文本存在一行Forbidden就忽略script实际流程。
4. 更新输出与证据为本次准确执行的检查，去掉笼统“all skills 100% fully verified”以及mock等同生产声明。故意失败时资源清理且不改workspace真实文件；只能清理实际核对属于本次测试的目录，reparse/路径越界拒绝保留。

## 验收

root可直接`node scripts/e2e-verify-skills.js`无预启动服务运行成功；新负向tests覆盖已有库/定义文件hash不变、错误技能规则拒绝、失败/超时关闭、并发与actor边界。测试不能真的改用户文件再还原；先创建隔离sentinel模拟原路径并证明未触碰，原真实文件只读核对hash。如现有API/CLI契约阻塞先报告具体原因，root先写MD再让原core负责修，禁止擅自修改他方文件。

此为既有R2验收与G0证据缺口，无需用户介入；不涉及真实发布或对外消息。
