# Review151：145独立复跑发现终止辅助进程结算竞态

## root实际结果与源码证据

root独立 `node scripts/run-pg-tests.js --embedded tests/pg-backup-tools/pg-backup-tools.test.js` 24项23通过1失败，0取消/跳过，自然20613.39ms exit1、自有PG停清。失败首项timeout实际返回termination=null，访问killerClosed报TypeError；其他23项（含真实简化dump/restore）通过。日志`.cache/review/root-149-helper-independent.log`。

source/test before和after一致：helper D709FEC00BAA92BA366FF4D6D018D4C674E2B025706294D50521932FC557714A，test A186053A3084CCA60142BFD30593E284C97E93080AFC7335E1FAC227366D49A0。证明不是运行中变源码。

runCommand child.close回调立即settle；与此同时terminateOnce异步 await terminateChild 内taskkill.close尚未返回，termination尚null。目标child已关闭不等于其辅助killer关闭；先resolve会丢失实际辅助收尾证明。145明确两者都需观察，因此不能简单把assert改optional或删killerClosed断言。

## 同145范围内修订

- child真实close即时缓存，但若已启动terminationInFlight，最终结算必须观察该单一有界终止流程和辅助killer真实close结果再生成完整payload。
- 正常close无终止流程不需虚构termination对象；超时/cancel失败保持，不能因晚close改成功。单一绝对grace不重置，若killer未知关闭如实字段/失败，不能false success；原error/late close/输出contract全部保留。
- 异步terminate拒绝有明确处理，不能void rejected造成unhandled；ownedchild/辅助资源失败与原timeout/cancel共同保存。测试可用必要真实重复采样/同步屏障验证竞态，但不模拟close事件、不增加固定sleep或预算掩盖。
- 最终helper专用包一次新日志，原root23/24与doer24/24都保留。原工具负向9/9与正式业务迁移150继续，不重复全unit/defaultPG/UI。

## 范围与状态

仍原107 DeepSeek单一修改145授权helper/tests，无新生产权限，不改150目录及已验收144/148测试。G1未接受该helper范围；147全部门槛保持。
