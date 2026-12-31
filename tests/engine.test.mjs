// Purely synthetic inputs. No audio devices, fixtures or saved output.
import test from 'node:test'
import assert from 'node:assert/strict'
import { render } from '../web/engine.js'
import { Worker, workerData, parentPort } from 'node:worker_threads'
import { once } from 'node:events'

// Provide a browser-style message port only inside a disposable test worker.
if (workerData === 'engine-transport') {
  globalThis.WorkerGlobalScope = class {}
  globalThis.self = new WorkerGlobalScope()
  self.postMessage = (value, transfer) => {
    assert.equal(new Set(transfer).size,7)
    parentPort.postMessage(value,transfer)
    assert.ok(value.tracks.every(t=>!t.byteLength))
    parentPort.postMessage('detached')
  }
  await import('../web/engine.js?worker')
  parentPort.once('message',data=>self.onmessage({data}))
} else {
  runTests()
}

function runTests(){
  const sr = 48000
  const duration = bpm => Math.round(sr * 60 * 16 / bpm)
  const kinds = ['tokens','start','call','message','spawn','join','result','stop']
  const events = (n=32) => Array.from({length:n}, (_,i) => ({
    ms: 17 + i * 173, kind: kinds[i%8], agent: i%4, value: 1 - (i%5) * .13
  }))
  const busy = {seq:0, bpm:127, key:5, events:events(), active:3}

  function tone(n, hz=211, channel=0) {
    const x = new Float32Array(n * 2)
    for (let i=0; i<n; i++) {
      x[2*i+channel] = .64 * Math.sin(i*2*Math.PI*hz/sr)
    }
    return x
  }

  function rms(x, first=0, end=x.length/2, ch=0) {
    let sum=0
    for (let i=first; i<end; i++) sum+=x[2*i+ch]**2
    return Math.sqrt(sum/(end-first))
  }

  function same(a,b) {
    return Buffer.from(a.buffer).equals(Buffer.from(b.buffer))
  }

  function check(out,bpm) {
    const {tracks,info} = out
    const n=duration(bpm)
    assert.equal(tracks.length,7)
    assert.equal(info.frames,n)
    assert.equal(info.bpm,bpm)
    assert.ok(Number.isInteger(info.seed) && info.seed>0 && info.seed<2**31)
    assert.ok(info.energy>=0 && info.energy<=1)
    assert.match(info.section,/[А-Яа-яЁё]/)
    for (const t of tracks) {
      assert.ok(t instanceof Float32Array)
      assert.equal(t.length,2*n)
      assert.ok(t[0]===0 && t[1]===0 && t.at(-1)===0 && t.at(-2)===0)
      let peak=0
      for (let i=0; i<t.length; i++) peak=Math.max(peak,Math.abs(t[i]))
      assert.ok(peak<1,'Non-finite value or clipped sample')
    }
  }

  test('exact four-bar clock, smooth boundaries and twelve sections', () => {
    const tempi=[80,83.5,100,121,124,125,126,127,128,129,151,160]
    const sections=new Set()
    for (const [seq,bpm] of tempi.entries()) {
      const out=render({...busy,seq,key:seq,bpm})
      check(out,bpm)
      assert.equal(out.seq,seq)
      assert.ok(out.tracks.every(t=>rms(t)>.001))
      sections.add(out.info.section)
    }
    assert.equal(sections.size,12)
  })

  test('stateless reconstruction, event accents, idle form and transposition', () => {
    const packet={...busy,seq:109,events:events(1024)}
    const first=render(packet)
    render({...busy,seq:0,bpm:80})
    const idle=render({...packet,active:0,events:[]})
    const again=render(packet)
    assert.deepEqual(first.info,again.info)
    assert.ok(first.tracks.every((t,i)=>same(t,again.tracks[i])))
    assert.ok(first.tracks.every((t,i)=>!same(t,idle.tracks[i])))
    assert.ok(idle.info.energy<first.info.energy)
    assert.equal(rms(idle.tracks[6]),0)
    const next=render({seq:110,bpm:127})
    assert.ok(!same(idle.tracks[2],next.tracks[2]))
    const shifted=render({...packet,key:1})
    assert.ok(!same(first.tracks[1],shifted.tracks[1]))
  })

  test('the first active phrase has two short scanner pulses and a descending tail', () => {
    const {tracks,info}=render({seq:0,bpm:128,active:1})
    assert.equal(info.scanner,true)
    const scan=tracks[6]
    let last=-1000
    const starts=[]
    for (let i=0;i<scan.length/2;i++) {
      if (Math.abs(scan[2*i])<=.003) continue
      if (i-last>220) starts.push(i)
      last=i
    }
    assert.equal(starts.length,3)
    assert.ok(last-starts[2]>starts[1]-starts[0])
    const crossings=(a,b)=>{
      let count=0
      for(let i=a+1;i<b;i++) if(scan[2*i]>0 && scan[2*i-2]<=0) count++
      return count
    }
    assert.ok(crossings(starts[2],starts[2]+4700)>crossings(last-4700,last))
  })

  test('each partial replacement leaves every other part bit-identical', () => {
    const reference=render(busy)
    const pcm=tone(4096)
    const original=pcm.slice()
    for (let i=0;i<7;i++) {
      const sources=Array(7).fill(null)
      sources[i]={pcm}
      const out=render({...busy,sources})
      assert.deepEqual(out.info.custom,sources.map(Boolean))
      assert.equal(out.info.scanner,i!==6)
      assert.ok(out.tracks.every((t,k)=>same(t,reference.tracks[k])===(k!==i)))
      assert.ok(rms(out.tracks[i])>.004)
      assert.equal(rms(out.tracks[i],0,out.info.frames,1),0)
    }
    assert.ok(same(pcm,original))
    const silent=render({...busy,sources:Array(7).fill({pcm:new Float32Array(9600)})})
    assert.ok(silent.tracks.every(t=>!t.some(Boolean)))
  })

  test('arbitrary phrase access in long samples with and without looping', () => {
    const n=duration(busy.bpm)
    const pcm=new Float32Array(4*n)
    pcm.set(tone(n,185))
    pcm.set(tone(n,263,1),2*n)
    for (const loop of [false,true]) {
      const sources=[{pcm,state:{voice:'raw',loop}}]
      const a=render({...busy,sources,seq:1})
      const b=render({...busy,sources,seq:0})
      assert.ok(rms(a.tracks[0],0,n,1)>.1 && !rms(a.tracks[0]))
      assert.ok(rms(b.tracks[0])>.1 && !rms(b.tracks[0],0,n,1))
      assert.ok(same(a.tracks[0],render({...busy,sources,seq:1}).tracks[0]))
    }
    const x=tone(6000)
    const single=render({...busy,sources:[{pcm:x,state:{loop:false}}]})
    assert.ok(rms(single.tracks[0],0,6000)>.1)
    assert.equal(rms(single.tracks[0],6100),0)
  })

  test('different input tempos keep drum attacks on the grid and pads in tune', () => {
    for (const bpm of [80,160]) {
      const beat=Math.round(sr*60/bpm)
      const kick=new Float32Array(2*beat)
      kick.set(tone(3000,98))
      const sources=[
        {pcm:kick,state:{voice:'kick',loop:true,bpm}},
        {pcm:tone(4*beat,230),state:{voice:'pad',loop:true,bpm}}
      ]
      const out=render({...busy,sources})
      check(out,busy.bpm)
      const [drums,pad]=out.tracks
      for(let k=0;k<16;k++){
        const pos=Math.round(k*out.info.frames/16)
        assert.ok(rms(drums,pos,pos+2800)>.05)
        assert.equal(rms(drums,pos+3300,pos+6300),0)
      }
      let count=0,last=-Infinity,span=0
      for (let i=1;i<pad.length/2;i++) {
        if (pad[2*i]<=0||pad[2*i-2]>0) continue
        const dt=i-last
        if (dt>120&&dt<330) {count++;span+=dt}
        last=i
      }
      assert.ok(count>300 && Math.abs(count*sr/span-230)<1.5)
    }
  })

  test('the worker transfers all seven buffers with the same data as render()', async () => {
    const worker=new Worker(new URL(import.meta.url),{workerData:'engine-transport'})
    try {
      const packet={...busy,seq:17,bpm:113,sources:[null,{pcm:tone(6000)}]}
      const received=once(worker,'message')
      worker.postMessage(packet)
      const [out]=await received
      const [end]=await once(worker,'message')
      assert.equal(end,'detached')
      const direct=render(packet)
      assert.deepEqual(out.info,direct.info)
      assert.ok(out.tracks.every((t,i)=>same(t,direct.tracks[i])))
    } finally {
      await worker.terminate()
    }
  })
}
