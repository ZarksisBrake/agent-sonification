// Seven independent stereo parts, 16 beats per phrase. Each render is a pure
// function of one packet: no running clock, output buffers or sample cache.
const SR = 48000
const DEFAULTS = ['kick', 'bass', 'pluck', 'heavy', 'pad', 'riser', 'scan']

function clock(tempo) {
  const bpm = clip(Number(tempo) || 128, 80, 160)
  const frames = Math.round(SR * 60 * 16 / bpm)
  const step = frames / 64
  const frame = k => Math.round(k * step)
  const at = k => frame(k) + (k % 2 ? Math.round(.09 * step) : 0)
  return { bpm, frames, step, frame, at }
}

const MINOR=[0,2,3,5,7,8,10]
const FORM=[
  // section, chord degrees, energy, space on the last beat
  ['Пульс и бас',          '1167',.57,0],
  ['Ответ мелодии',        '1145',.66,0],
  ['Тема над басом',       '6371',.75,0],
  ['Смена ритма',          '1467',.69,1],
  ['Воздушная пауза',      '6411',.34,0],
  ['Подъём к теме',        '4475',.61,1],
  ['Полный грув',          '1167',.88,0],
  ['Встречный мотив',      '6147',.80,1],
  ['Свободное пространство','6345',.45,0],
  ['Возвращение баса',     '1167',.89,0],
  ['Высокая тема',        '4615',.78,0],
  ['Тихая развязка',       '6511',.51,1]
]
// Onset, diatonic target, duration, emphasis. Answers leave a breathing space.
const CALL=[[2,0,2,.92],[5,2,1,.74],[9,4,2.6,1],[12,3,1,.68],[14,2,1.4,.83]]
const REPLY=[[1,4,2.4,.92],[6,3,1,.68],[8,2,1.6,.79],[11,0,3.6,1]]
const SINE=Float32Array.from({length:16385},(_,n)=>Math.sin(n*Math.PI/8192))
const clip=(x,l=0,h=1)=>Math.min(h,Math.max(l,x))
const mod=(x,m)=>(x%m+m)%m
const hz=m=>440*Math.pow(2,(m-69)/12)
const semi=d=>12*Math.floor(d/7)+MINOR[mod(d,7)]
const smooth=x=>x<=0?0:x>=1?1:x*x*(3-2*x)

function sin(p){
  const t=16384*(p-Math.floor(p)),i=t|0
  return SINE[i]+(SINE[i+1]-SINE[i])*(t-i)
}

function hash(n){
  n=Math.imul(n^(n>>>16),0x7feb352d)
  n=Math.imul(n^(n>>>15),0x846ca68b)
  return (n^(n>>>16))>>>0
}

function tag(text){
  let h=2166136261
  for(let i=0;i<text.length;i++)h=Math.imul(h^text.charCodeAt(i),16777619)
  return h
}

function noiseSource(seed){
  let s=seed|0||1
  return ()=>{s^=s<<13;s^=s>>>17;s^=s<<5;return s/2147483648}
}

function add(y,i,s,pan){
  const k=2*i
  y[k]+=s*(1-pan);y[k+1]+=s*(1+pan)
}

// A clap and kick can coincide. Give only the loudest transients a soft knee.
function headroom(x){
  const over=Math.abs(x)-.74
  return over<=0?x:Math.sign(x)*(.74+over/(1+over/.22))
}

// Keep the groove independent of event rate. Multiple events on a single step
// push the same accent toward a ceiling rather than stacking additional hits.
function activity(seq,events,active,step){
  const time=e=>Number.isFinite(e.ms)?e.ms:0
  let lo=Infinity,hi=-Infinity,material=0,hashes=hash(seq+177)
  const steps=new Float32Array(64),moves=new Float32Array(64)
  const keys=Array.from({length:4},()=>({low:0,high:0,reply:0,open:0,side:0}))
  for(const e of events){lo=Math.min(lo,time(e));hi=Math.max(hi,time(e))}
  for(const e of events){
    const type=String(e.kind||''),agent=tag(String(e.agent??0)),value=clip(Number(e.value)||0)
    const place=hi>lo?Math.round(63*(time(e)-lo)/(hi-lo)):mod(Math.floor(time(e)*.001*SR/step),64)
    const bar=keys[place>>4],weight=.25+.75*value
    const side=(agent&1?1:-1)*(.3+.7*((agent>>>1)%11)/10)
    material+=weight
    hashes=hash(hashes^agent^tag(type)^Math.imul(place+1,761)^Math.floor(value*65535))
    steps[place]+=weight*(1-steps[place])
    moves[place]=.43*moves[place]+.57*side
    bar.side=.8*bar.side+.2*side
    const dim=type==='tokens'||type==='start'||type==='stop'||type==='abort'?'low':
        type==='spawn'||type==='join'?'open':type==='result'||type==='message'?'reply':'high'
    bar[dim]+=weight*(1-bar[dim])
  }
  const power=1-Math.exp(-material/8)
  const density=clip(.73*power+.27*(1-Math.exp(-active/3)))
  const seed=(hash(hashes^Math.imul(active,1327))&0x7fffffff)||1
  const index=seq%FORM.length,cycle=Math.floor(seq/FORM.length)
  const [section,chords,base,exit]=FORM[index]
  const energy=clip(base+.18*density+.025*sin(cycle*.27))
  return {seq,index,cycle,section,chords,energy,exit,pause:index===4||index===8,
                  steps,moves,keys,density,seed}
}

function kick(y,start,freq,vol,rnd){
  let ph=0,bend=145,snap=1,sustain=vol,second=.22
  const decay=Math.exp(-8.8/SR),decay2=Math.exp(-20/SR)
  for(let i=0;i<15744&&i+start<y.length/2;i++){
    ph+=(freq+bend+42*snap)/SR;bend*=.99879;snap*=.994
    const env=smooth(i/52)*smooth((15743-i)/2850)*sustain
    const drive=sin(ph)+second*sin(2*ph)+.045*rnd()*snap
    add(y,start+i,drive*env,0)
    sustain*=decay;second*=decay2
  }
}

function hat(y,start,open,vol,pan,rnd){
  const count=open?7400:2800
  let lp=0,lag=0,level=vol
  for(let i=0;i<count&&i+start<y.length/2;i++){
    const x=rnd()
    lp+=.62*(x-lp);lag+=.31*(lp-lag)
    const tone=lp-lag
    add(y,start+i,tone*level*smooth(i/44)*smooth((count-i)/590),pan)
    level*=open ? .99952:.99858
  }
}

function clap(y,start,vol,rnd){
  let low=0,top=0,side=0
  for(let i=0;i<10400&&start+i<y.length/2;i++){
    top+=.42*(rnd()-top);low+=.106*(top-low);side+=.46*(rnd()-side)
    const t=i/SR,s=t<.028?t%.014:t-.028
    const env=vol*smooth(s/.0015)*Math.exp(-s*(t<.028?140:21))*smooth((10400-i)/1400)
    const body=(top-low+.064*sin(184*t))*env,w=side*env*.14
    y[2*(start+i)]+=body+w;y[2*(start+i)+1]+=body-w
  }
}

function bass(y,start,freq,length,vol,drive){
  let phase=0,punch=1,sustain=.36
  const decay=Math.exp(-8/SR)
  for(let i=0;i<length&&start+i<y.length/2;i++){
    phase+=freq*(1+.09*punch)/SR
    punch*=.99875
    const env=smooth(i/255)*smooth((length-i)/1584)*(.64+sustain)
    sustain*=decay
    const body=.84*sin(phase)+(.19+.13*drive)*sin(2*phase)+(.09+.06*punch)*sin(3*phase)+.038*drive*sin(5*phase)
    add(y,start+i,vol*body*env,0)
  }
}

function pluck(y,start,freq,gate,vol,pan,colour,step){
  const life=Math.round(gate*step)+6300
  let env=1,shape=1
  const decay=Math.exp(-(4.2+2/gate)/SR)
  for(let i=0;i<life&&i+start<y.length/2;i++){
    const p=freq*i/SR
    const a=env*vol*smooth(i/190)*smooth((life-i)/6100)
    const soft=sin(p+.045*shape*sin(p*2))
    const z=.76*soft+.16*sin(p*1.002)+(.095+.19*colour)*shape*sin(2*p)+.13*shape*sin(3*p)
    add(y,start+i,z*a,pan)
    shape*=.99966;env*=decay
  }
}

function echo(y,delay){
  for(let n=delay;n<y.length/2;n++){
    y[2*n]+=.205*y[2*(n-delay)+1]
    y[2*n+1]+=.23*y[2*(n-delay)]
  }
}

function closest(degree,target){
  let chosen=degree,best=Infinity
  for(let d=degree-14;d<=degree+14;d++){
    if(![0,2,4].includes(mod(d-degree,7)))continue
    const step=semi(d),loss=Math.abs(step-target)
    if(loss<best){best=loss;chosen=step}
  }
  return chosen
}

// D/E contain no partials above 880 Hz. Render at 12 kHz and interpolate
// in place with four-point Lagrange weights at 1/4, 1/2 and 3/4.
function interpolate(y){
  for(let c=0;c<2;c++){
    let a=0,b=y[c],d=y[c+8]
    for(let i=c;i+6<y.length;i+=8){
      const e=i+16<y.length?y[i+16]:0
      y[i+2]=(105*b+35*d-7*a-5*e)/128
      y[i+4]=(9*(b+d)-a-e)/16
      y[i+6]=(35*b+105*d-5*a-7*e)/128
      a=b;b=d;d=e
    }
  }
}

// Soft sustained stereo tones. A and B own the sub octave. Each evolving
// bed has its own envelope instead of re-attacking all tones on every beat.
function air(y,bar,degree,base,vol,open,grid){
  const start=grid.frame(16*bar),end=grid.frame(16*bar+16)
  const tones=[0,2,4].map(k=>{
    let m=base+semi(degree+k)
    while(m>69)m-=12
    while(m<50)m+=12
    return hz(m)/SR
  }).sort((a,b)=>a-b)
  const [a,b,c]=tones
  for(let j=Math.ceil(start/4)*4;j<end;j+=4){
    const i=j-start,p=i/(end-start),t=i/SR
    const v=vol*smooth(p/.18)*smooth((1-p)/.23)*(.85-.15*sin(t*.56))
    const mid=sin(a*i)+.67*sin(b*i)+.52*sin(c*i)+open*.24*sin(2*c*i)
    const l=sin(a*i*1.0014+.14)+.65*sin(c*i*.9987)
    const r=sin(a*i*.9983+.09)+.63*sin(c*i*1.0015)
    y[2*j]+=v*(mid+.42*l);y[2*j+1]+=v*(mid+.42*r)
  }
}

function rotor(y,freq,vol,key,{frames:N,at}){
  const a=freq/SR,b=a*1.5
  for(let i=0;i<N;i+=4){
    const p=i/N,t=i/SR,v=vol*smooth(p/.047)*smooth((1-p)/.074)
    const swell=.55+.32*sin(t*.27)+.13*sin(t*.54)
    const u=a*i+.08*sin(t*.47)
    const body=.65*sin(u)+.27*sin(b*i)+(.06+.23*swell)*sin(2*u)
    const width=.13*sin(3*u+t*.91)
    const f=v*(.72+.27*swell)
    y[2*i]+=f*(body+width);y[2*i+1]+=f*(body-width)
  }
  interpolate(y)
  // A pair of restrained pitched pulses, answering activity without metal impacts.
  if(key>0){
    for(const tick of [35,37]){
      const start=at(tick)
      for(let i=0;i<9400;i++){
        const t=i/SR
        const v=key*.112*smooth(i/350)*smooth((9400-i)/4600)*Math.exp(-12*t)
        add(y,start+i,v*(sin(t*freq*3)+.18*sin(t*freq*6)),tick===35?-.13:.13)
      }
    }
  }
}

function sweep(y,level,lift,rnd,grid){
  const N=grid.frames,BEAT=grid.step*4
  const span=grid.frame(lift?24:12),start=N-span
  let top=0,low=0,pan=0
  for(let i=0;i<span;i++){
    const v=i/span,env=level*smooth(v)*smooth((1-v)/.105)
    top+=(.065+.26*v)*(rnd()-top);low+=.028*(top-low);pan+=.18*(rnd()-pan)
    const x=env*(top-low)*(.73+.22*sin(i/BEAT*2)),w=env*pan*.27
    y[2*(start+i)]=x+w;y[2*(start+i)+1]=x-w
  }
}

// A pitched scanner reply: two short interrogating pulses, a breath, and
// a rounded descent into the tonic. No noise burst at either end.
function scanner(y,m,grid,root){
  const {step,at}=grid
  const cue=m.keys.findIndex(k=>k.open>.45||k.reply>.5)
  const bar=cue<0?m.seed%3:cue
  const start=at(16*bar+(m.seed&1?4:6))
  const power=.28+.13*m.density
  const gap=Math.round(step*.97)
  const pulse=Math.round(Math.min(.072*SR,.65*step))
  const tail=Math.round(step*(m.index%3===2?2.3:3.25))
  for(let k=0;k<3;k++){
    const long=k===2,span=long?tail:pulse
    const offset=start+(long?2*gap+Math.round(.22*step):k*gap)
    const pan=long?0:k ? .11:-.11
    let p=0,bend=1
    const fall=Math.exp(-(long?4.4:2.8)/span)
    for(let i=0;i<span;i++){
      const t=i/span
      const pitch=long?1+.48*bend:2+.035*bend
      p+=root*pitch/SR
      bend*=fall
      const env=smooth(i/265)*smooth((1-t)/(long ? .38:.3))
      const signal=.8*sin(p+.025*sin(2*p))+.15*sin(2*p)+.05*sin(3*p)
      const level=long ? .94-.36*t:.79+.1*k
      add(y,offset+i,signal*env*power*level,pan)
    }
  }
}

function scale(y,j,g){y[j]*=g;y[j+1]*=g}

function synthesize(tracks,custom,m,grid,key,respond){
  const {index:phrase,chords,energy,steps,moves,keys,density,seed,cycle,exit:breakEnd}=m
  const {step:STEP,frame,at,frames:N}=grid
  const airBreak=phrase===4,bridge=phrase===8,lift=phrase===5
  const rnd=noiseSource(seed)
  const [A,B,C,D,E,F,G]=tracks
  const root=60+key,low=27+mod(key-3,12),drumHz=clip(hz(low+3),47,63)
  const accent=(k)=>steps[k]+.46*(steps[k+1]||0)+.31*(steps[k-1]||0)
  const drums=new Uint8Array(16)
  for(let bar=0;bar<4;bar++){
    const k=bar*16,shape=keys[bar],degree=+chords[bar]-1
    const bassMidi=27+mod(key+semi(degree)-3,12)
    const sparse=airBreak||bridge&&bar<2||lift&&bar<2
    const exit=breakEnd&&bar===3
    const reply=(bar%2===1)!==(phrase===10&&bar===2)
    const playLead=!(phrase===0&&bar===1||airBreak&&bar%2||phrase===11&&bar===3)
    for(let beat=0;beat<4;beat++){
      const step=k+beat*4,off=step+2
      if(exit&&beat===3)break
      const drop=sparse?beat===0&&bar%2===0:!(lift&&bar===3&&beat===2)
      if(drop){
        drums[bar*4+beat]=1
        if(!custom[0])kick(A,frame(step),drumHz,.74+(beat===0 ? .035:0)+.036*accent(step),rnd)
      }
      if(!custom[0]&&beat%2===1&&(!sparse||beat===3)){
        clap(A,at(step)+110,.31+.09*energy+.06*shape.reply,rnd)
      }
      if(!custom[0]&&(!sparse||beat%2===0)){
        hat(A,at(off),beat===3||energy>.69,.185+.105*energy+.08*shape.high+.056*accent(off),.1+moves[off]*.15,rnd)
        if(!sparse&&(steps[step+3]>.15||shape.high>.55&&beat%2||energy>.74&&beat===1)){
          hat(A,at(step+3),false,.12+.07*shape.high,-.16+moves[step+3]*.2,rnd)
        }
      }
      if(!custom[1]&&(!sparse||beat===0&&bar%2===1)){
        const ghost=beat===3&&bar%2===0||beat===1&&shape.low>.36
        const pickup=beat===2&&(phrase===7||phrase===9)
        const note=pickup?bassMidi+7:bassMidi
        const vol=(.37+.17*energy+.048*shape.low+.022*accent(off))*(sparse ? .67:1)
        bass(B,at(off),hz(note),(ghost?1.07:sparse?4.5:1.97)*STEP|0,vol,.22+.52*energy+.26*shape.low)
        if(ghost&&!exit){
          bass(B,at(off+1),hz(bassMidi+(shape.open>.4?12:7)),4150,.28+.075*density,.68)
        }
      }
    }
    if(playLead&&!custom[2]){
      const cell=reply?REPLY:CALL
      for(let i=0;i<cell.length;i++){
        let [tick,degreeTarget,len,weight]=cell[i]
        if(exit&&tick>11||sparse&&i%2||phrase===0&&bar===0&&i>2)continue
        if(i===cell.length-1&&shape.reply>.35){tick-=1;degreeTarget+=2}
        const target=semi(degreeTarget+((phrase===10||cycle%3===1&&bar===3)?2:0))
        const answer=i===cell.length-1||i===0||len>=2
        const tone=answer?closest(degree,target):target
        const step=k+tick,high=shape.open>.61&&i===1
        const f=hz(root+tone+(high?12:0))
        const emphasis=(.192+.099*energy+.032*shape.reply+.045*accent(step))*weight
        pluck(C,at(step),f,len,emphasis,(reply ? .13:-.13)+moves[step]*.14,.28+.4*energy+.3*shape.high,STEP)
      }
      if(shape.reply>.45&&!exit&&!sparse)
        pluck(C,at(k+7),hz(root+closest(degree,7)),.85,.123,-.2*shape.side,.67,STEP)
    }
    if(!custom[4])air(E,bar,degree,root-12,.045+.023*(1-energy)+.019*shape.open,shape.reply,grid)
  }
  if(!custom[4])interpolate(E)
  if(!custom[2])echo(C,frame(3))
  if(!custom[3])rotor(D,hz(low+12),.084+.042*(1-energy),Math.max(...keys.map(x=>x.open)),grid)
  if(!custom[5])sweep(F,.112+.092*energy+.085*density+(lift ? .12:0),lift||breakEnd,noiseSource(hash(seed^137)),grid)
  if(!custom[6]&&respond)scanner(G,m,grid,hz(48+key))
  // Pump the sustained parts only at the drum pattern's actual attacks.
  // A separate noise seed keeps the sweep invariant when replacing drums.
  for(let beat=0;beat<16;beat++){
    const start=frame(4*beat),end=frame(4*beat+4),release=(end-start)*.48
    for(let i=start;i<end;i++){
      const pulse=drums[beat]?1-smooth((i-start)/release):0
      const edge=i<60?smooth(i/60):i<N-2080?1:smooth((N-1-i)/2080)
      const j=2*i
      A[j]=headroom(A[j]*edge);A[j+1]=headroom(A[j+1]*edge)
      if(pulse===0&&edge===1)continue
      scale(B,j,edge*(1-.76*pulse))
      scale(C,j,edge*(1-.25*pulse))
      scale(D,j,edge*(1-.55*pulse))
      scale(E,j,edge*(1-.41*pulse))
      scale(F,j,edge*(1-.14*pulse))
    }
  }
}

// Local sample slots receive already decoded stereo PCM at 48 kHz.
// Each slot replaces exactly one part. A silent selection stays silent.
function family(role){
  if(role==='kick')return 'kick'
  if(['snare','clap'].includes(role))return 'back'
  if(['closed','open','shaker'].includes(role))return 'hat'
  if(['tom','click','metal'].includes(role))return 'perc'
  if(['powerbass','bass','sub','rumble'].includes(role))return 'bass'
  if(['pluck','lead','stab'].includes(role))return 'hook'
  if(['heavy','deep','pulse','air','noise','pad'].includes(role))return 'bed'
  if(role==='scan')return 'scan'
  if(['fall','impact','drop','riser'].includes(role))return 'sweep'
  return 'raw'
}

function source(item,index,m,grid){
  const x=item.pcm,st=item.state||{}
  if(!(x instanceof Float32Array)||x.length<4||x.length%2)
    throw new TypeError('Нужен стереосэмпл 48 кГц')
  const name=st.voice||DEFAULTS[index],role=family(name)
  const n=x.length/2,bpm=clip(Number(st.bpm)||grid.bpm,80,160),loop=st.loop!==false
  const percussion=['kick','back','hat','perc'].includes(role)
  const short=n<.93*SR*60/bpm
  const cyclic=loop&&!short
  let period=cyclic?Math.round(n*bpm/grid.bpm):n
  if(cyclic&&bpm!==grid.bpm){
    const near=grid.frame(2*Math.round(period/(2*grid.step)))
    if(Math.abs(near-period)<period*.025&&period<grid.frames)period=near
  }
  const cursor=cyclic?(m.seq*grid.frames)%period:0
  return {x,n,role,period,percussion,cyclic,loop,cursor,
      texture:['pad','noise','air'].includes(name)}
}

// Taper only a loop boundary, never the individual grains used for stretching.
function copyLoop(y,d,s,pos,count){
  let p=mod(pos,s.n)
  while(count>0){
    const size=Math.min(count,s.n-p)
    y.set(s.x.subarray(p*2,(p+size)*2),d*2)
    for(let i=0;i<Math.min(size,48-p);i++)scale(y,2*(d+i),smooth((p+i)/48))
    for(let i=Math.max(0,s.n-p-120);i<size;i++)scale(y,2*(d+i),smooth((s.n-p-i-1)/120))
    count-=size;d+=size;p=0
  }
}

// Match both stereo channels together before a splice. Search only locally,
// with a coarse pass followed by a short sample-accurate search.
function aligned(y,d,s,anchor,fade){
  const p=mod(anchor,s.n),x=s.x
  if(p<fade+720||p>s.n-721)return anchor
  let best=Infinity,shift=0
  function search(lo,hi,inc,stride){
    for(let delta=lo;delta<=hi;delta+=inc){
      let loss=0
      for(let j=fade;j>0;j-=stride){
        const i=2*(d-j),k=2*(p+delta-j)
        const l=y[i]-x[k],r=y[i+1]-x[k+1]
        loss+=l*l+r*r
      }
      loss=loss*stride/fade+delta*delta*1e-11
      if(loss<best){best=loss;shift=delta}
    }
  }
  search(-704,704,16,23)
  const mid=shift
  best=Infinity
  search(mid-15,mid+15,1,13)
  return anchor+shift
}

function playedLoop(y,s,{frames:N,frame}){
  const {period,n,x}=s
  if(period===n){
    copyLoop(y,0,s,s.cursor,N)
  }else{
    // Clock from absolute output time, never from the last splice. Preserve
    // percussion attacks on exact 16ths. Sustained notes use waveform matching.
    for(let k=0;k<64;k++){
      const d=frame(k),STEP=frame(k+1)-d
      const src=Math.round((s.cursor+d)*n/period)
      if(s.percussion){
        const count=Math.min(STEP,Math.round((s.cursor+d+STEP)*n/period)-src)
        copyLoop(y,d,s,src,count)
        for(let i=0;i<108;i++){
          scale(y,2*(d+i),smooth(i/72))
          scale(y,2*(d+count-1-i),smooth(i/108))
        }
        continue
      }
      const fade=1200
      const anchor=d?aligned(y,d,s,src,fade):src
      if(d){
        let a=mod(anchor-fade,n)
        for(let j=0;j<fade;j++){
          const i=2*(d-fade+j),g=smooth(j/fade)
          y[i]+=(x[2*a]-y[i])*g
          y[i+1]+=(x[2*a+1]-y[i+1])*g
          if(++a===n)a=0
        }
      }
      copyLoop(y,d,s,anchor,STEP)
    }
  }
}

// Short loops play at their recorded pitch. Never overlap copies of a hit.
function hits(y,s,m,{frames:N,at}){
  const onsets=[]
  for(let k=0;k<64;k++){
    const b=k>>4,q=k%16,t=k%4,bar=m.keys[b]
    const extra=m.steps[k]>.22||bar.high>.64&&m.energy>.7
    if(m.exit&&k>=60)break
    let hit=false
    switch(s.role){
      case 'kick':hit=t===0&&(!m.pause||q===0);break
      case 'back':hit=q===4||q===12;break
      case 'hat':hit=t===2||t===3&&extra;break
      case 'perc':hit=[0,6,11].includes(q)||extra&&q===14;break
      case 'bass':hit=t===2||t===1&&bar.low>.55&&q===9;break
      case 'hook':hit=(b%2?REPLY:CALL).some(n=>n[0]===q)||extra&&q===7;break
      case 'scan':hit=b===1&&(q===0||q===2&&s.n<.14*SR);break
      case 'sweep':hit=q===(m.exit?8:12)&&(b===3||m.energy>.7&&b===1);break
      case 'bed':hit=q%4===0||extra&&q===10;break
      default:hit=[0,6,10].includes(q)||q===13&&extra
    }
    if(hit&&(!m.pause||b%2===0||extra||s.role==='sweep'||s.role==='scan'))onsets.push(at(k))
  }
  for(let k=0;k<onsets.length;k++){
    const d=onsets[k],size=Math.min(s.n,(onsets[k+1]??N)-d)
    y.set(s.x.subarray(0,size*2),d*2)
    const fade=Math.min(300,size>>2)
    for(let i=0;i<fade;i++){
      scale(y,2*(d+i),smooth(i/(s.percussion?36:96)))
      scale(y,2*(d+size-1-i),smooth(i/fade))
    }
  }
}

// Compute the offset directly from the phrase number, including the final
// partial phrase of a long, non-looping sample.
function passage(y,s,m,{frames:N,frame,step}){
  const pos=(m.seq%Math.ceil(s.n/N))*N,left=s.n-pos
  let t=0
  if(!pos&&left<N){
    const variation=m.steps.findIndex(z=>z>.38)
    if(s.role==='back')t=4
    else if(s.role==='hat'||s.role==='bass')t=2
    else if(s.role==='sweep')t=48
    else if(s.role==='scan')t=16
    else if(s.role!=='kick'&&s.role!=='bed')t=variation<0?(m.seq%3)*2:variation%12
    t=Math.min(t,Math.floor((N-left)/step))
  }
  const start=frame(t),size=Math.min(N-start,left)
  y.set(s.x.subarray(2*pos,2*(pos+size)),start*2)
  const fade=Math.min(220,Math.floor(size/4))
  for(let i=0;i<fade;i++){
    scale(y,2*(start+i),smooth(i/Math.min(60,fade)))
    scale(y,2*(start+size-i-1),smooth(i/fade))
  }
}

// A local answer reuses an earlier attack at native speed, replacing rather
// than layering the destination. Source and destination never overlap.
function answer(y,t,k,len,{frames:N,at,frame}){
  const d=at(t),count=Math.min(N-d,frame(len))
  let best=0,src=-1
  for(let p=k;p>=Math.max(0,k-6);p--){
    const a=frame(p)
    if(a+count>d)continue
    let power=0
    for(let j=0;j<Math.min(count,3000);j+=41)power+=Math.abs(y[2*(a+j)])+Math.abs(y[2*(a+j)+1])
    if(power>best){best=power;src=a}
    if(power>4)break
  }
  if(src<0||best<.03)return
  for(let j=0;j<count;j++){
    const g=smooth(j/124)*smooth((count-1-j)/330)
    for(let c=0;c<2;c++){
      const pos=2*(d+j)+c
      y[pos]+=(.83*y[2*(src+j)+c]-y[pos])*g
    }
  }
}

function arrange(y,s,m,grid){
  const {frames:N,frame}=grid
  const use=new Uint8Array(64).fill(1),role=s.role
  const rest=(a,b)=>use.fill(0,a,b)
  const open=m.keys.some(e=>e.open>.43),peak=m.energy>.87
  const air=role==='bed',lift=role==='sweep'
  if(role==='scan'){
    rest(16,m.energy>.76?48:64)
  }else if(lift){
    // Save the long rise for the second half. Shorter fills finish the turn.
    rest(0,m.exit||m.index===5||open?32:48)
  }else if(air){
    if(s.texture){
      if(!m.pause&&!open)rest(12,24)
      if(!peak)rest(48,58)
    }else{
      if(!open&&m.index%3===0)rest(0,8)
      if(!m.pause&&!open)rest(m.index%2?12:24,m.index%2?26:39)
      if(peak)rest(48,56)
    }
  }else if(role==='hook'){
    if(!m.keys[0].reply&&m.index%2===0)rest(0,m.pause?16:8)
    if(!peak&&!m.keys[1].reply)rest(24,32)
    if(!m.keys[2].reply)rest(m.pause?32:40,m.pause?48:46)
    if(!open&&!m.keys[3].reply)rest(58,64)
  }else if(role==='bass'){
    if(m.pause)rest(16,32)
    if(!peak&&m.index%3===0&&!m.keys[2].low)rest(40,48)
  }else if(role==='kick'){
    if(m.pause)rest(16,32)
    if(m.exit&&m.index===5)rest(56,64)
  }else if(s.percussion){
    if(!m.keys[0].high&&!peak)rest(0,8)
    if(m.pause)rest(32,48)
  }else if(m.pause)rest(24,32)
  let lastAnswer=-2
  for(let b=0;b<4;b++){
    const p=b*16,e=m.keys[b]
    if(lastAnswer===b-1)continue
    if(role==='hook'&&(e.reply>.35||e.high>.48||peak&&b===1)){
      rest(p+8,p+10)
      use.fill(1,p+10,p+14)
      answer(y,p+10+(e.reply>.6?1:0),p+(e.side>0?5:2),3,grid)
    }else if(role==='bass'&&(e.low>.43||peak&&b===2)){
      rest(p+8,p+11)
      use.fill(1,p+11,p+14)
      answer(y,p+11,p+6,2,grid)
    }else if((role==='hat'||role==='perc'||role==='back')&&e.high>.34){
      use.fill(1,p+14,p+16)
      answer(y,p+15,p+10,1,grid)
    }else if(role==='raw'&&e.open>.55&&b===3){
      rest(p+8,p+10);answer(y,p+11,p+4,3,grid)
    }else continue
    lastAnswer=b
  }
  // Keep a genuinely sparse selection audible if all its attacks fall in rests.
  let strongest=0,atPeak=0,audible=0
  for(let k=0;k<64;k++){
    let power=0
    for(let i=frame(k),end=frame(k+1);i<end;i+=31)power+=Math.abs(y[2*i])+Math.abs(y[2*i+1])
    if(power>strongest){strongest=power;atPeak=k}
    if(use[k])audible+=power
  }
  if(audible<strongest*.6)use.fill(1,Math.max(0,atPeak-4),Math.min(64,atPeak+6))
  const fade=air?8200:lift?4100:s.percussion?134:430
  for(let k=0;k<64;k++){
    if(use[k])continue
    const start=frame(k)
    let next=k+1
    while(next<64&&!use[next])next++
    const end=frame(next)
    y.fill(0,2*start,2*end)
    for(let i=0;i<fade;i++){
      const g=smooth(i/fade)
      if(start>i)scale(y,2*(start-i-1),g)
      if(end+i<N)scale(y,2*(end+i),g)
    }
    k=next-1
  }
}

// One-pole colour and a short gain ramp on a 16th-note grid. No resonant
// feedback or external carrier. Silent PCM stays silent at every setting.
function shape(y,s,m,{frame,frames:N}){
  let l=0,r=0,last=0,alpha=0
  const body=s.role==='bed',bottom=s.role==='bass',lead=s.role==='hook'
  const dry=!s.loop,steady=s.role==='kick'||s.role==='back'
  for(let k=0;k<64;k++){
    const b=k>>4,t=k%4,event=m.keys[b]
    const hit=m.steps[k]+.35*(m.steps[k+1]||0)
    const push=clip(.57*hit+.30*(bottom?event.low:body?event.open:lead?event.reply:event.high)+.13*m.density)
    let level=.69+.19*m.energy+.17*push
    let bright=.36+.32*m.energy+.21*push
    if(s.percussion){bright+=.11;if(steady)level+=.05}
    if(!dry){
      const excite=hit>.35||event.reply>.58&&k%8===6
      if(body||bottom||lead){
        if(t===0)level*=body ? .70:bottom ? .76:.89
        if(t===2)level+=.07
      }
      if(body)bright*=.62
      if(m.pause&&!excite){
        if(b%2===1&&s.percussion&&k%8>=4)level=0
        else if(!body)level*=.68
      }
      if(!steady&&!body&&s.cyclic){
        // Let a busier agent open syncopated replies in otherwise quiet spaces.
        if((k%16===7||k%16===13)&&!excite)level*=lead ? .28:.59
        if(t===3&&excite)level+=.105
      }
      if(m.exit&&k>=60&&!body&&s.role!=='sweep')level*=k<62 ? .46:0
      if(s.role==='sweep')level*=.61+.39*k/63
    }
    const target=clip(level),cut=clip(bright,.15,.96)
    if(!k){last=target;alpha=cut}
    const ramp=s.percussion?215:720
    const dg=(target-last)/ramp,dc=(cut-alpha)/ramp
    const start=frame(k),end=frame(k+1)
    for(let j=0;j<end-start;j++){
      const i=2*(start+j)
      if(j<ramp){last+=dg;alpha+=dc}
      l+=alpha*(y[i]-l);r+=alpha*(y[i+1]-r)
      if(!Number.isFinite(l)||!Number.isFinite(r))throw new TypeError('Некорректное значение сэмпла')
      const gain=last*(start+j<48?smooth((start+j)/48):start+j>N-146?smooth((N-start-j-1)/144):1)
      y[i]=headroom(gain*l);y[i+1]=headroom(gain*r)
    }
  }
}

// Each call accepts optional independent slots. Null selects the built-in
// instrument. Input arrays are never mutated, detached, or retained.
export function render(data={}){
  const seq=Number.isSafeInteger(data.seq)&&data.seq>=0?data.seq:0
  const events=Array.isArray(data.events)?data.events:[]
  const active=clip(Math.floor(Number(data.active)||0),0,10000)
  const key=Number.isInteger(data.key)?mod(data.key,12):5
  const grid=clock(data.bpm),{frames,bpm}=grid
  const m=activity(seq,events,active,grid.step)
  const custom=DEFAULTS.map((_,i)=>data.sources?.[i]!=null)
  const tracks=DEFAULTS.map(()=>new Float32Array(2*frames))
  const scannerOn=!custom[6]&&(events.length>0||active>0)
  if(custom.some(slot=>!slot))synthesize(tracks,custom,m,grid,key,scannerOn)
  for(let i=0;i<7;i++){
    if(!custom[i])continue
    const s=source(data.sources[i],i,m,grid),y=tracks[i]
    if(s.cyclic){
      playedLoop(y,s,grid)
      arrange(y,s,m,grid)
    }else if(s.loop)hits(y,s,m,grid)
    else passage(y,s,m,grid)
    shape(y,s,m,grid)
  }
  const {energy,section,seed}=m
  return {seq,tracks,info:{energy,section,seed,frames,bpm,key,custom,
      scanner:scannerOn,events:events.length,active}}
}

if(typeof WorkerGlobalScope!=='undefined'&&self instanceof WorkerGlobalScope){
  self.onmessage=({data})=>{
    const output=render(data)
    self.postMessage(output,output.tracks.map(t=>t.buffer))
  }
}
