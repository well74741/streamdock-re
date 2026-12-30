"""数字时钟灯效：五列拉长斜体数字（物理间隙补偿）、中间每秒闪烁冒号、外圈 22 颗沿用内置灯光、
23/24 蓝色闪烁、按键 13/3 切换日期星期与秒、自动校时。

只执行仓库示例（node 绘图模型），不启动浏览器/设备，不碰用户数据。
"""
import json
import shutil
import subprocess
import unittest

from test_effects import FX, ROOT


@unittest.skipUnless(shutil.which('node'), '未安装Node，时钟绘图模型测试跳过')
class EffectClockTests(unittest.TestCase):
    def run_clock(self, script, key_gap=27, key_size=64, ring=None):
        size = min(740 * .5 / (3 + 2 * .12), 1000 * .74 / (5 + 4 * .12))
        config = {'keys': [{'key': k, 'x': x, 'y': y, 'size': size, 'screen': k <= 15}
                           for k, (x, y) in FX.KEY_POINTS.items()],
                  'leds': [{'index': i, 'x': x, 'y': y} for i, (x, y) in enumerate(FX.LED_POINTS)],
                  'keyGap': key_gap, 'keySize': key_size, 'ring': ring}
        result = subprocess.run(['node', '-e', script, json.dumps(config), str(ROOT / 'app/ui/effect-clock.js')],
                                cwd=ROOT, capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + '\n' + result.stderr)

    def test_gap_compensated_digits_colon_blue_front_and_ring(self):
        script = r"""
const fs=require('fs'), vm=require('vm'), assert=require('assert');
const cfg=JSON.parse(process.argv[1]), source=fs.readFileSync(process.argv[2],'utf8');
const handlers={}; let submitted, texts=[], arcs=[], transforms=[], tx=0, ty=0, stack=[], draws=[], fills=[];
function makeCtx(kind){
  let font=kind==='logical'?'900 300px "Segoe UI", "Microsoft YaHei", "Arial Black", Arial, sans-serif':'10px sans-serif';
  const c={get font(){return font}, set font(v){font=v},textAlign:'',textBaseline:'',fillStyle:'',strokeStyle:'',lineWidth:1,
   fillRect(){}, strokeRect(){},
   save(){stack.push([tx,ty,font])}, restore(){[tx,ty,font]=stack.pop()},
   translate(x,y){tx+=x;ty+=y},
   transform(a,b,c,d,e,f){transforms.push(['m',a,b,c,d,e,f])},
   scale(x,y){transforms.push(['s',x,y])},
   createLinearGradient(){return {addColorStop(){}}},
   measureText(s){return {width:200,actualBoundingBoxLeft:100,actualBoundingBoxRight:100,
     actualBoundingBoxAscent:220,actualBoundingBoxDescent:0}},
   fillText(s,x,y){texts.push({s,x:tx+x,y:ty+y,fill:this.fillStyle,font}); fills.push([s,this.fillStyle])},
   drawImage(src,sx,sy,sw,sh,dx,dy,dw,dh){draws.push({sx,sy,sw,sh,dx,dy,dw,dh})},
   beginPath(){}, arc(x,y,r){arcs.push({x,y,r,kind})}, fill(){}};
  return c;
}
let fixed=new Date(2026,11,29,16,18,30,100);
let wall=fixed.getTime(), hostTime=12345.6;
class FakeDate extends Date{constructor(...a){super(...(a.length?a:[wall]))}}
FakeDate.now=()=>wall;
const main=makeCtx('main');
const logical=makeCtx('logical');
logical.canvas={width:428,height:246};
const api={ctx:main,width:1000,height:740,...cfg,Date:FakeDate,
 audio:{available:false,status:'stopped',level:0,bands:Array(8).fill(0)},
 on(name,fn){handlers[name]=fn},render(colors){submitted=colors},log(){}};
// 模拟 OffscreenCanvas：逻辑画布 428x246，单独记录它的绘制
api.OffscreenCanvas=class{constructor(w,h){this.width=w;this.height=h;return logical}
 getContext(){return this._ctx||logical}};
logical.getContext=()=>logical;
vm.runInNewContext(source,{M18FX:api,Date:FakeDate,OffscreenCanvas:api.OffscreenCanvas});
function draw(ms){
  fixed=new Date(2026,11,29,16,18,30,ms); wall=fixed.getTime(); hostTime=ms;
  texts=[];arcs=[];transforms=[];draws=[];tx=0;ty=0;stack=[];
  handlers.frame({time:hostTime,dt:.05,frame:1});
}
// 1) 逻辑画布 428×246 上画整张时钟：左两列小时、右两列分钟
draw(100);
assert.strictEqual(logical.canvas.width,428); assert.strictEqual(logical.canvas.height,246);
const digitTexts = texts.filter(t=>/^\d$/.test(t.s));
assert.strictEqual(digitTexts.map(t=>t.s).join(''),'1618','左两列小时、右两列分钟');
// 每列中心 = 列 * (64+27) + 32：32 / 123 / 214 / 305 / 396
[0,1,3,4].forEach((col,i)=>assert(Math.abs(digitTexts[i].x-(col*91+32))<.01,'第 '+(i+1)+' 列居中，实际 '+digitTexts[i].x));
// 斜体（水平错切）且纵向拉长
const m=transforms.find(t=>t[0]==='m'), s=transforms.find(t=>t[0]==='s');
assert(m&&Math.abs(m[3])>.05,'应为斜体');
assert(s&&s[2]>s[1]*1.5,'应上下拉长（实际 '+s[1].toFixed(2)+'/'+s[2].toFixed(2)+'）');
// 2) 15 块 64×64 切块从逻辑画布贴到每颗键的物理矩形；列与行都按 27px 间隙补偿
assert.strictEqual(draws.length,15,'15 颗屏幕键各切一块');
const byKey={}; for(const k of cfg.keys) byKey[k.key]=k;
for(let key=1;key<=15;key++){
  const d=draws.find(x=>Math.abs(x.dx-(byKey[key].x-byKey[key].size/2))<.01&&Math.abs(x.dy-(byKey[key].y-byKey[key].size/2))<.01);
  assert(d,'缺键 '+key);
  assert.strictEqual(d.sx,((key-1)%5)*91); assert.strictEqual(d.sy,(2-Math.floor((key-1)/5))*91);
  assert.strictEqual(d.sw,64); assert.strictEqual(d.sh,64);
  assert(Math.abs(d.dw-byKey[key].size)<.01 && Math.abs(d.dh-byKey[key].size)<.01);
}
// 3) 中间列冒号：上下两个点落在中间列（x=214）
const dots=()=>arcs.filter(a=>a.kind==='logical'&&a.r===7);
assert.strictEqual(dots().length,2,'冒号闪烁时两个点');
assert(Math.abs(dots()[0].x-214)<.01&&dots()[0].y<dots()[1].y);
// 4) 外圈 22 颗沿用内置灯光（M18FX.ring），23/24 蓝色闪烁（亮蓝 / 暗蓝）
assert.strictEqual(submitted.length,24);
for(let i=0;i<22;i++) assert.strictEqual(JSON.stringify(Array.from(submitted[i])),JSON.stringify(cfg.ring[i]),'外圈第 '+(i+1)+' 颗应取内置灯光');
const front=submitted.slice(22).map(c=>Array.from(c));
assert.strictEqual(JSON.stringify(front),'[[70,170,255],[70,170,255]]','冒号亮时 23/24 亮蓝');
assert(front[0][2]>front[0][0] && front[0][2]>front[0][1],'23/24 应是蓝色');
draw(700);
assert.strictEqual(dots().length,0,'后半秒冒号熄灭');
assert.strictEqual(JSON.stringify(submitted.slice(22).map(c=>Array.from(c))),'[[10,28,64],[10,28,64]]','冒号灭时 23/24 暗蓝');
assert(submitted[22][2]>submitted[22][0],'暗蓝也应偏蓝');
// 5) 按键 13 切换日期星期：16:18 → 12/29 周二；再次点击隐藏
draw(100);
assert(!texts.some(t=>t.s==='12/29'),'默认不显示日期');
handlers.key({key:13,down:true,time:0});
draw(100);
assert(texts.some(t=>t.s==='12/29'),'点击 13 号显示日期');
assert(texts.some(t=>t.s==='周二'),'点击 13 号显示星期（2026-12-29 是周二）');
handlers.key({key:13,down:true,time:0});
draw(100);
assert(!texts.some(t=>t.s==='12/29'),'再次点击 13 号隐藏日期');
// 6) 按键 3 切换实时秒数
assert(!texts.some(t=>t.s==='30'&&t.y>190),'默认不显示秒数');
handlers.key({key:3,down:true,time:0});
draw(100);
assert(texts.some(t=>t.s==='30'&&t.y>190),'点击 3 号显示实时秒数');
// 字体回归：日期/秒数走 fitText 改了字号后，下一帧主数字仍须是 300px 大字（不能缩到键面底部）
assert(/^900 300px /.test(texts.find(t=>t.s==='1').font),'主数字字体被 fitText 污染：'+texts.find(t=>t.s==='1').font);
assert(/^900 42px /.test(texts.find(t=>t.s==='30'&&t.y>190).font),'秒数字体应为 42px');
draw(1000);
assert(texts.some(t=>t.s==='31'&&t.y>190),'秒数实时变化');
handlers.key({key:3,down:true,time:0});
draw(100);
assert(!texts.some(t=>t.s==='31'&&t.y>190),'再次点击 3 号隐藏秒数');
// 其他键不切换
handlers.key({key:14,down:true,time:0}); handlers.key({key:1,down:true,time:0});
draw(100);
assert(!texts.some(t=>t.s==='12/29') && !texts.some(t=>/^\d\d$/.test(t.s)&&t.y>190),'其他键不改变显示');
console.log('数字时钟：间隙补偿切块、拉长斜体、冒号闪烁、外圈内置灯光、23/24 蓝色闪烁、13/3 切换日期与秒。');
"""
        ring = [[(i * 11) % 256, (i * 23) % 256, (i * 37) % 256] for i in range(22)]
        self.run_clock(script, ring=ring)

    def test_auto_calibration_reanchors_after_system_clock_jump(self):
        script = r"""
const fs=require('fs'), vm=require('vm'), assert=require('assert');
const cfg=JSON.parse(process.argv[1]), source=fs.readFileSync(process.argv[2],'utf8');
const handlers={}; let logs=[], wall=1700000000100;
class FakeDate extends Date{constructor(...a){super(...(a.length?a:[wall]))}}
const ctx={font:'',textAlign:'',textBaseline:'',fillStyle:'',strokeStyle:'',lineWidth:1,
 fillRect(){}, strokeRect(){}, save(){}, restore(){}, translate(){}, transform(){}, scale(){},
 createLinearGradient(){return {addColorStop(){}}},
 measureText(){return {width:200,actualBoundingBoxLeft:100,actualBoundingBoxRight:100,actualBoundingBoxAscent:220,actualBoundingBoxDescent:0}},
 fillText(){}, drawImage(){}, beginPath(){}, arc(){}, fill(){}};
const api={ctx,width:1000,height:740,...cfg,keySize:64,keyGap:27,Date:FakeDate,
 audio:{available:false,status:'stopped',level:0,bands:Array(8).fill(0)},
 on(n,f){handlers[n]=f}, render(){}, log(...a){logs.push(a.join(' '))}};
api.OffscreenCanvas=class{constructor(w,h){this.width=w;this.height=h}getContext(){return ctx}};
vm.runInNewContext(source,{M18FX:api,Date:FakeDate,OffscreenCanvas:api.OffscreenCanvas});
const frame=(host)=>{wall+=50;handlers.frame({time:host,dt:.05,frame:1})};
frame(1000); frame(1040); frame(1080);
assert(logs.some(l=>l.includes('已对齐系统时间')),'首次应记录已对齐系统时间：'+logs.join('|'));
const before=logs.length;
// 系统时间被手动/NTP 往前跳 5 秒：下一次 tick 应检测到并重新对齐
wall+=5000; frame(1120);
assert(logs.some(l=>l.includes('系统时间跳变')),'系统时间跳变应重新对齐：'+logs.join('|'));
// 小抖动不触发跳变
const n=logs.length; wall+=80; frame(1160);
assert.strictEqual(logs.filter(l=>l.includes('系统时间跳变')).length, logs.slice(0,n).filter(l=>l.includes('系统时间跳变')).length,'小抖动不触发跳变');
console.log('自动校时：首次对齐 + 系统时间跳变重锚 + 小抖动忽略。');
"""
        self.run_clock(script)


if __name__ == '__main__':
    unittest.main()
