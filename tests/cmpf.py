import sys,glob,os
import numpy as np
from PIL import Image
a,b=sys.argv[1:3]
for p in sys.argv[3:]:
    n=mx=0; cnt=0; tot=0
    for f in sorted(glob.glob(f"{p}/out-{a}/*")):
        g=f.replace("out-"+a,"out-"+b)
        if not os.path.exists(g): continue
        x=np.asarray(Image.open(f)).astype(int); y=np.asarray(Image.open(g)).astype(int); n+=1
        if x.shape!=y.shape: print(p,"GROESSE",x.shape,y.shape); continue
        d=np.abs(x-y); mx=max(mx,int(d.max())); cnt+=int((d.max(axis=2)>0).sum()); tot+=d.shape[0]*d.shape[1]
    print(p[9:],b,n,"Bilder, max Abweichung",mx,"| Pixel anders %.4f %%"%(100*cnt/max(1,tot)))
