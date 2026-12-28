# Reconstruye el decodificador de Whisper (mismos pesos int8) con el bucle de decodificación dentro del grafo ONNX.
import onnx,numpy as np,re,sys
from onnx import numpy_helper as nh, helper as h, TensorProto as T
F,I=T.FLOAT,T.INT64
TS,EOT,V=50364,50257,51865
def build(s,out):
    src=onnx.load(f'/tmp/m/sherpa-onnx-whisper-{s}/{s}-decoder.int8.onnx').graph
    meta={p.key:p.value for p in onnx.load(f'/tmp/m/sherpa-onnx-whisper-{s}/{s}-encoder.int8.onnx').metadata_props}
    W={i.name:nh.to_array(i) for i in src.initializer}
    L,D,H=int(meta['n_text_layer']),int(meta['n_text_state']),int(meta['n_text_head']); d=D//H
    ids=sorted(int(re.search(r'_(\d+)_quantized',k)[1]) for k in W if re.match(r'onnx::MatMul_\d+_quantized$',k))
    assert len(ids)==L*8,(len(ids),L)
    ini=[];nodes=[];c=[0]
    def K(name,a): ini.append(nh.from_array(np.asarray(a),name)); return name
    def N(op,ins,n=1,**a):
        o=[f'{op}_{c[0]}_{j}' for j in range(n)]; c[0]+=1; nodes.append(h.make_node(op,ins,o,**a)); return o[0] if n==1 else o
    i64=lambda n,v:K(n,np.array(v,np.int64)); f32=lambda n,v:K(n,np.array(v,np.float32))
    i64('i0',0);i64('i1',1);i64('a0',[0]);i64('a1',[1]);i64('am1',[-1]);i64('TS',TS);i64('EOT',EOT);i64('TSa',[TS]);i64('Va',[V])
    f32('ninf',-1e9);f32('scale',d**-.5);i64('sh',[1,-1,H,d]);i64('shD',[1,-1,D]);i64('i50',TS+50);i64('big',[1<<40])
    K('emb_qi',np.zeros(0,np.int8));ini.pop()
    E=W['textDecoder.token_embedding.weight'];sc=(np.abs(E).max(1,keepdims=True)/127).astype(np.float32);q=np.round(E/sc).astype(np.int8)
    K('emb_s',sc);K('emb_s1',sc[:,0]);K('pos',W['textDecoder.positional_embedding'].astype(np.float32))
    K('tril',np.triu(np.full((448,448),-1e9,np.float32),1));K('idx',np.arange(V,dtype=np.int64))
    sup=np.zeros(V,np.float32);sup[EOT+1:TS]=-1e9
    for t in meta['non_speech_tokens'].split(','): sup[int(t)]=-1e9
    K('sup',sup);
    # emb transposed as weight: outer Transpose, folded at load
    def lin(x,m,bias=True):
        n=f'onnx::MatMul_{m}';K(n,W[n+'_quantized']);K(n+'s',W[n+'_scale']);K(n+'z',W[n+'_zero_point'])
        xq,xs,xz=N('DynamicQuantizeLinear',[x],3);r=N('MatMulInteger',[xq,n,xz,n+'z']);r=N('Mul',[N('Cast',[r],to=F),N('Mul',[xs,n+'s'])])
        if bias: b=f'onnx::Add_{m-1}';K(b,W[b].astype(np.float32)); r=N('Add',[r,b])
        return r
    def ln(x,p): K(p+'w',W[p+'.weight'].astype(np.float32));K(p+'b',W[p+'.bias'].astype(np.float32)); return N('LayerNormalization',[x,p+'w',p+'b'],axis=-1,epsilon=1e-5)
    n=N('Shape',['cur'],start=1,end=2); end=N('Add',['off',n])
    x=N('Mul',[N('Cast',[N('Gather',['emb_q','cur'])],to=F),N('Gather',['emb_s','cur'])]); x=N('Add',[x,N('Slice',['pos','off',end,'a0'])])
    mask=N('Slice',[N('Slice',['tril','off',end,'a0']),'a0',end,'a1'])
    nk,nv=[],[]
    def split(t,perm): return N('Transpose',[N('Reshape',[t,'sh'])],perm=perm)
    def merge(t): return N('Reshape',[N('Transpose',[t],perm=[0,2,1,3]),'shD'])
    for l in range(L):
        m=ids[l*8:l*8+8];p=f'textDecoder.blocks.{l}.'
        y=ln(x,p+'attn_ln');qq=N('Mul',[split(lin(y,m[0]),[0,2,1,3]),'scale'])
        k=N('Concat',[f'pk{l}',split(lin(y,m[1],False),[0,2,3,1])],axis=3);v=N('Concat',[f'pv{l}',split(lin(y,m[2]),[0,2,1,3])],axis=2);nk.append(k);nv.append(v)
        a=N('Softmax',[N('Add',[N('MatMul',[qq,k]),mask])],axis=-1);x=N('Add',[x,lin(merge(N('MatMul',[a,v])),m[3])])
        y=ln(x,p+'cross_attn_ln');qq=N('Mul',[split(lin(y,m[4]),[0,2,1,3]),'scale'])
        a=N('Softmax',[N('MatMul',[qq,f'ck{l}'])],axis=-1);x=N('Add',[x,lin(merge(N('MatMul',[a,f'cv{l}'])),m[5])])
        y=ln(x,p+'mlp_ln');x=N('Add',[x,lin(N('Gelu',[lin(y,m[6])]),m[7])])
    x=N('Slice',[ln(x,'textDecoder.ln'),'am1','big','a1'])
    xq,xs,xz=N('DynamicQuantizeLinear',[x],3);r=N('MatMulInteger',[xq,'emb_qT',xz]);lo=N('Mul',[N('Cast',[r],to=F),N('Mul',['emb_s1',xs])]);lo=N('Reshape',[lo,'am1'])
    first=N('Equal',['it','i0'])
    W2=lambda cnd,a,b:N('Where',[cnd,a,b]);AND=lambda a,b:N('And',[a,b]);NOT=lambda a:N('Not',[a])
    lo=W2(first,N('Add',[lo,'bias']),lo)
    # reglas de marcas de tiempo
    is1=N('GreaterOrEqual',['t1','TS']);is2=N('GreaterOrEqual',['t2','TS']);ists=N('GreaterOrEqual',['idx','TS']);istx=N('Less',['idx','EOT'])
    pend=AND(is1,NOT(is2));tmin=N('Add',['lts',W2(pend,'i0','i1')])
    ban=N('Or',[AND(AND(AND(is1,is2),ists),NOT(first)),AND(pend,istx)])
    ban=N('Or',[ban,AND(ists,N('Or',[N('Less',['idx',tmin]),N('Greater',['idx','maxts'])]))])
    ban=N('Or',[ban,AND(first,N('Or',[NOT(ists),N('Greater',['idx','i50'])]))])
    lr=W2(ban,'ninf',N('Add',[lo,'sup']));lp=N('LogSoftmax',[lr],axis=-1)
    pts=N('ReduceLogSumExp',[N('Slice',[lp,'TSa','Va','a0'])],keepdims=0);ptx=N('ReduceMax',[N('Slice',[lp,'a0','TSa','a0'])],keepdims=0)
    lr=W2(AND(N('Greater',[pts,ptx]),NOT(ists)),'ninf',lr)
    f=W2('rules',lr,lo);lp=N('LogSoftmax',[f],axis=-1)
    u=N('RandomUniformLike',[lp],low=1e-7,high=0.9999999);gum=N('Neg',[N('Log',[N('Neg',[N('Log',[u])])])])
    tok=N('ArgMax',[N('Add',[lp,N('Mul',[gum,'temp'])])],axis=0,keepdims=0);p=N('Gather',[lp,tok])
    newts=W2(N('GreaterOrEqual',[tok,'TS']),tok,'lts')
    go=NOT(N('Equal',[tok,'EOT']));cur=N('Reshape',[tok,'sh11']);i64('sh11',[1,1])
    vi=h.make_tensor_value_info
    bi=[vi('it',I,[]),vi('cin',T.BOOL,[]),vi('cur',I,[1,None]),vi('off',I,[1]),vi('t1',I,[]),vi('t2',I,[]),vi('lts',I,[])]
    st0=['prompt','a0_','t10','t20','l0'];sto=[cur,end,tok,N('Identity',['t1']),newts]
    for l in range(L): bi+=[vi(f'pk{l}',F,[1,H,d,None]),vi(f'pv{l}',F,[1,H,None,d])];st0+=['ek','ev'];sto+=[nk[l],nv[l]]
    bo=[vi(go,T.BOOL,[])]+[vi(o,t,None) for o,t in zip(sto,[I]*5+[F]*2*L)]+[vi(tok+'s',I,[]),vi(p,F,[])]
    nodes.append(h.make_node('Identity',[tok],[tok+'s']))
    outer=[nh.from_array(q,'emb_q')]; body=h.make_graph(nodes,'cuerpo',bi,bo,ini)
    O=lambda n,a:outer.append(nh.from_array(np.asarray(a),n))
    O('a0_',np.array([0],np.int64));O('t10',np.int64(TS));O('t20',np.int64(TS));O('l0',np.int64(TS-1));O('ek',np.zeros((1,H,d,0),np.float32));O('ev',np.zeros((1,H,0,d),np.float32))
    O('ct',np.bool_(True));O('rs',np.array([L,-1,H,d],np.int64))
    pre=[h.make_node('Transpose',['emb_q'],['emb_qT'],perm=[1,0]),h.make_node('Reshape',['cross_k','rs'],['ckr']),h.make_node('Reshape',['cross_v','rs'],['cvr']),
         h.make_node('Transpose',['ckr'],['ckt'],perm=[0,2,3,1]),h.make_node('Transpose',['cvr'],['cvt'],perm=[0,2,1,3]),
         h.make_node('Split',['ckt'],[f'ck{l}' for l in range(L)],axis=0,num_outputs=L),h.make_node('Split',['cvt'],[f'cv{l}' for l in range(L)],axis=0,num_outputs=L)]
    loop=h.make_node('Loop',['max','ct']+st0,[f'_o{j}' for j in range(len(st0))]+['tokens','logprobs'],body=body)
    g=h.make_graph(pre+[loop],'decodificador',[vi('prompt',I,[1,'n']),vi('cross_k',F,[L,1,1500,D]),vi('cross_v',F,[L,1,1500,D]),vi('max',I,[]),vi('maxts',I,[]),vi('rules',T.BOOL,[]),vi('temp',F,[]),vi('bias',F,[V])],
        [vi('tokens',I,['m']),vi('logprobs',F,['m'])],outer)
    m=h.make_model(g,opset_imports=[h.make_opsetid('',20)],ir_version=9);onnx.save(m,out);print(out,len(m.SerializeToString())/1e6)
if __name__=='__main__':
    for s in ('base','small'): build(s,f'{s}-loop.onnx')
