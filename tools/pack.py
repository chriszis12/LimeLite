#!/usr/bin/env python3
"""Packs assets/game-data.json (models, animations, textures) into one small file, public/game.<hash>.bin.
Everything is lossless: numbers are only rearranged so they compress better, and src/game.html puts them back (unpackData).
usage: python3 tools/pack.py   -> prints the file name"""
import json,base64,zlib,struct,hashlib,glob,os,sys
import numpy as np
try:
    import zopfli.zlib as Z
    def deflate(b):return Z.compress(b,numiterations=15)
except ImportError:
    def deflate(b):return zlib.compress(b,9)
ROOT=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
size=lambda b:len(zlib.compress(b,9))
def shuffle(b,n):return np.frombuffer(b,np.uint8).reshape(-1,n).T.tobytes()
def delta(b,step):
    a=np.frombuffer(b,'<i4').astype(np.int64);d=a.copy();d[step:]-=a[:-step]
    d=((d+2**31)%2**32-2**31).astype(np.int32);return ((d<<1)^(d>>31)).astype('<u4').tobytes()
def best(b,w):
    """region codes: [stride, delta step]; [1,0] means untouched"""
    c=[(size(b),b,1,0)]
    if len(b)%w==0 and len(b)>=w*8:
        s=shuffle(b,w);c.append((size(s),s,w,0))
        if w==4:
            for st in(1,2,3,4):
                s=shuffle(delta(b,st),4);c.append((size(s),s,4,st))
    return min(c,key=lambda x:x[0])
def filt(b,regs):
    o=bytearray(b);out=[]
    for off,n,w in regs:
        n-=n%w
        if n<256:continue
        _,x,s,d=best(bytes(b[off:off+n]),w)
        if s>1:o[off:off+n]=x;out.append([off,n,s,d])
    return bytes(o),out
def glb_regs(b):
    n=struct.unpack('<I',b[12:16])[0];j=json.loads(b[20:20+n]);base=28+n;r=[];W={5120:1,5121:1,5122:2,5123:2,5125:4,5126:4}
    for i,v in enumerate(j['bufferViews']):
        a=[x for x in j['accessors'] if x.get('bufferView')==i]
        if a:r.append((base+v.get('byteOffset',0),v['byteLength'],v.get('byteStride') or W[a[0]['componentType']]))
    return r
def skeleton(b):
    """the driver model is never drawn, only its bones are used: keep the node tree and leave the mesh out"""
    n=struct.unpack('<I',b[12:16])[0];j=json.loads(b[20:20+n])
    for x in j['nodes']:x.pop('mesh',None);x.pop('skin',None)
    for k in('meshes','skins','materials','accessors','bufferViews','buffers','animations'):j.pop(k,None)
    return json.dumps(j,separators=(',',':')).encode()
def fbx(b):
    """stores the FBX arrays unpacked (they were zlib compressed one by one) and drops the edge list, which nothing reads"""
    T={'f':4,'d':8,'i':4,'l':8,'b':1};wide=struct.unpack('<I',b[23:27])[0]>=7500;H,hs=('<QQQ',24) if wide else ('<III',12);out=bytearray(b[:27]);regs=[]
    def node(o):
        e,np_,pl=struct.unpack(H,b[o:o+hs]);nl=b[o+hs];name=b[o+hs+1:o+hs+1+nl];q=o+hs+1+nl
        if e==0:out.extend(b[o:q]);return None
        if name==b'Edges':return e
        at=len(out);out.extend(bytes(hs));out.append(nl);out.extend(name);ps=len(out)
        for _ in range(np_):
            t=chr(b[q])
            if t in T:
                n,enc,cl=struct.unpack('<III',b[q+1:q+13]);raw=b[q+13:q+13+(cl if enc else n*T[t])];q+=13+len(raw)
                if enc:raw=zlib.decompress(raw)
                assert len(raw)==n*T[t];out.extend(t.encode()+struct.pack('<III',n,0,len(raw)));regs.append((len(out),len(raw),T[t]));out.extend(raw)
            else:
                l=5+struct.unpack('<I',b[q+1:q+5])[0] if t in'SR' else 1+{'C':1,'Y':2,'I':4,'F':4,'D':8,'L':8}[t]
                out.extend(b[q:q+l]);q+=l
        plen=len(out)-ps
        while q<e:
            r=node(q)
            if r is None:break
            q=r
        struct.pack_into(H,out,at,len(out),np_,plen);return e
    o=27
    while True:
        r=node(o)
        if r is None:break
        o=r
    out.extend(b[o+hs+1:]);return bytes(out),regs
def anim(q,clips,nb):
    """each rotation channel becomes the change of its change from frame to frame, high bytes first"""
    Q=np.frombuffer(q,'<i2').reshape(-1,nb,4);o=0;L=[]
    for c in clips:
        A=Q[o:o+c['k']].astype(np.int32);o+=c['k'];D=A.copy();D[1:]-=A[:-1];E=D.copy();E[2:]-=D[1:-1];L.append(E.transpose(1,2,0).reshape(-1))
    a=np.concatenate(L).astype(np.int16).astype(np.int32);z=((a<<1)^(a>>15)).astype(np.uint16);return (z>>8).astype(np.uint8).tobytes()+(z&255).astype(np.uint8).tobytes()
def main():
    d=json.load(open(os.path.join(ROOT,'assets/game-data.json')));b64=lambda s:base64.b64decode(s.split(',')[-1]);F={};N=d['nanim'];files=[]
    def add(name,b,regs=()):
        b,r=filt(b,regs);files.append(b);F[name]=[len(b)]+([r] if r else [])
    add('anim',anim(b64(N['q']),N['clips'],len(N['bn'])));add('animp',b64(N['p']))
    add('glb',skeleton(b64(d['glb'])))
    f,r=fbx(b64(d['char']));add('char',f,r)
    for k in('pump','scar','sniper','pick'):b=b64(d[k]);add(k,b,glb_regs(b))
    for k,v in d['tex'].items():add('tex/'+k,b64(v))
    head=json.dumps({'f':F,'n':{k:v for k,v in N.items() if k not in('q','p')}},separators=(',',':')).encode()
    raw=struct.pack('<I',len(head))+head+b''.join(files);out=deflate(raw)
    for o in glob.glob(os.path.join(ROOT,'public/game.*.bin')):os.remove(o)
    name='game.%s.bin'%hashlib.sha1(out).hexdigest()[:10];open(os.path.join(ROOT,'public',name),'wb').write(out)
    print(name,len(raw),len(out));[print(' ',k,v[0],zl) for (k,v),zl in zip(F.items(),map(size,files))]
main()
