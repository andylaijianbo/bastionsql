# Review 86：显式多个测试参数仍可能丢失未匹配项

root 源码及真实 helper 复现：PG patterns=[tests/integration/pg.test.js, tests/integration/not-present.test.js]，返回 OK、files 仅 pg.test.js、passthrough=[]。第二项错误参数被丢弃，若已存在的一项通过，调用者以为两项都执行。79 明确要求显式未匹配不能假绿，目前仅所有参数都未匹配时才传递。

## 范围

G4 原 DeepSeek V4.1 Flash，在83完成后或独立小提交顺序处理：仅 scripts/lib/test-selection.js、tests/test-runner-selection、证据，原runner文件仅确有需要时改。其他文件不动。

## 修订与验收

- 每个显式pattern独立求匹配，任一未匹配不得被另一项掩盖。选择明确启动前失败，或完整保留未匹配参数使Node非零；不得运行后报全通过。仍保留所有未匹配的harness启动信号测试参数原行为。
- 一个有效+一个不存在、多个重叠有效glob、有效+跨库、目录分隔Windows/Linux、默认空选择各负向/正常；运行两runner实际入口证明混合缺失非零，不能仅helper断言。
- 不必重跑169秒MySQL生命周期全套；修改不涉及服务生命周期，仅准备真实入口可启动前拒绝。更新79证据：默认选择已root通过，但显式混合参数在86修复前未接受。
