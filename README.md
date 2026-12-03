# 中试小窑的余热烘箱接入和保温阶段续作

## 现场资料

heat 的 common 是共管观察，directional 记录入或出；valves 的 applied 只来自现场确认。batches 的 mode=continuous 指连续不可用两热段相加，interruptible 可按资料累积。schedules 给供方自用保留。

availability 给独立热源能实际提供的用途，local=Y 表明无共享管依赖。原保温单在真实验证结果不足时可主动申请完整重做，已发生的独立预热仍有可见凭据。工序可计时窗为左闭右开。

保温需要完整的合格时段。可补证的缺口暂时待核；检测证实低于该阶段的 minimum 时，连续段到此结束，恢复后重新计连续时间。

## 终端联调

使用 Node.js 24。现场资料为合成数据，多个本机设备进程可用不同的 JSON 来件运行。默认端口由系统分配，启动时输出 port，可在资料路径后另传端口。

    node tools/device.mjs inputs.json
    npm test

以 GET /feed 读取来件，stream 是文件的顶层数组名。offset 表示已读条数，limit 表示本页上限，本机返回 stream、records、next、end。重复读取同一偏移会得到相同来件，偏移不代表业务时刻或设备序号。

向 POST /inbox 发送包含 id、payload 的 JSON 对象，可看到程序原样记录所收到的来件，并返回 HTTP 202 和同一 id。收讫只证明报文进入设备端，业务动作与外部物证由对应的来件确认。
