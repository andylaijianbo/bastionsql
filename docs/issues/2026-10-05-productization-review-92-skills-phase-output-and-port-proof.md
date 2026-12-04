# Review 92：88 中断文件的实际失败与端口假阳性

root独立当前skills专用24 tests、21 pass、3 fail，0skip/cancelled，75.15秒自然退出（`.cache/review/skills-interrupted88.log`）。84旧22绿和32正常流程仍为历史有效结果，88追加包未完成。

## 现状

- 新work/seed/request测试匹配worker打印的phase标签，但supervisor并未输出这些标签，仅解析worker result并输出summary，父流程stdout没有预期阶段标签。seed/request端口断言还匹配“label PASS”，summarize实际是“PASS label”。不能删阶段/端口检查，需真实观测接线。
- 端口探测setTimeout调用done(true)，把两秒无结果也当“拒绝连接”。超时不是ECONNREFUSED，也不是端口已关闭的证明。定时器未在真实结果后清除。
- work依然budget1500，88原要求正常前序有足够预算，避免CLI已过期而永不进入work。phase验证需要稳定到达，并非仅改regex。

## 原G3 DeepSeek恢复后继续88/92

只原脚本/helper/tests/evidence：以受控非秘密phase/port结果真实转发或IPC给supervisor/测试，必需阶段缺失FAIL；端口仅真实拒绝类别可通过，connect成功FAIL，等待超时FAIL（清timer/socket、处理一次），测试注入无响应证明不能假绿。实际进程exit/reap仍是删除目录前提。

给work合适独立总预算/cleanup预算，所有故障真实运行至目标阶段；正确匹配实际summary状态且断言PASS，不以仅存在label代替。重新24+全部自然退出与正常完整脚本，证据数量更新后root复审。保留84已修主体，不改变生产接口或技能权限。
