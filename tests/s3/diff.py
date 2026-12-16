import json,sys,re,collections,gzip,os
# diff.py <bun.json.gz> <ours.json> [regex] [max]: our results against those of Bun, case by case. A difference that known.json
# gives a reason for is only counted; with ALL=1 it is shown as well. Exits with 1 when there are others
n=sys.argv[1]; rx=re.compile(sys.argv[3] if len(sys.argv)>3 else ''); mx=int(sys.argv[4]) if len(sys.argv)>4 else 40
name=os.path.basename(n).split('.')[0]
known=[k[1:] for k in json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'known.json'))) if k[0]==name and (len(k)<5 or k[4]==os.environ.get('NODE_MAJOR'))]
a=json.load(gzip.open(n)); b=json.load(open(sys.argv[2]))
def walk(x,y,p=''):
    if type(x)==type(y)==dict:
        for k in list(x)+[k for k in y if k not in x]:
            if k in('stack','keys','own') or k=='lastModified': continue
            yield from walk(x.get(k,'<none>'),y.get(k,'<none>'),p+'.'+k)
    elif type(x)==type(y)==list and len(x)==len(y):
        for i,(u,v) in enumerate(zip(x,y)): yield from walk(u,v,p+f'[{i}]')
    elif x!=y: yield p,x,y
same=other=shown=0; why=collections.Counter()
for c in list(a)+[c for c in b if c not in a]:
    d=list(walk(a.get(c,'<nocase>'),b.get(c,'<nocase>')))
    if not d: same+=1; continue
    reason=next((w for cases,paths,w,*_ in known if re.search(cases,c) and all(re.search(paths,p) for p,_,_ in d)),None)
    if reason: why[reason]+=1
    else: other+=1
    if rx.search(c) and shown<mx and (not reason or os.environ.get('ALL')):
        shown+=1; print('##',c)
        for p,x,y in d[:4]: print('  ',p,'\n     bun ',json.dumps(x,ensure_ascii=False)[:230],'\n     ours',json.dumps(y,ensure_ascii=False)[:230])
print(f'{name}: {len(a)} cases, {same} the same, {sum(why.values())} differ for a known reason, {other} for another')
for w,c in why.most_common(): print(f'  {c:4} {w}')
sys.exit(other>0)
