import gzip,json,base64,shutil
A='/home/claude/app/models/';SZ=30*1024*1024
src={'ort-wasm':'package/dist/ort-wasm-simd-threaded.wasm','base-enc':'base-enc.onnx','base-dec':'base-loop.onnx','small-enc':'small-enc.onnx','small-dec':'small-loop.onnx','speaker':'/tmp/m/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx'}
man={}
for k,p in src.items():
    r=open(p,'rb').read();b=gzip.compress(r,9,mtime=0);parts=[]
    for i in range(0,len(b),SZ):
        n=f'{k}-{i//SZ}.bin';open(A+n,'wb').write(b[i:i+SZ]);parts.append({'file':n,'bytes':len(b[i:i+SZ])})
    man[k]={'bytes':len(b),'raw':len(r),'parts':parts}
import onnx
m={x.key:x.value for x in onnx.load('/tmp/m/sherpa-onnx-whisper-base/base-encoder.int8.onnx').metadata_props}
t=['']*50257
for l in open('/tmp/m/sherpa-onnx-whisper-base/base-tokens.txt'):
    q=l.split()
    if len(q)==2 and int(q[1])<50257:t[int(q[1])]=q[0]
json.dump({'version':2,'files':man,'languages':dict(zip(m['all_language_codes'].split(','),map(int,m['all_language_tokens'].split(','))))},open(A+'manifest.json','w'),indent=1)
json.dump(t,open(A+'tokens.json','w'))
print({k:v['bytes']/1e6 for k,v in man.items()},t[:3],t[-2:])
