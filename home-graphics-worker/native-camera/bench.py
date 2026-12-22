import sys,time,json; sys.path.insert(0,r"E:/VidForgeHomeBoost/graphics-releases/20261019-quarantine-g12/native-camera")
import numpy as np,cv2; from camera_native import *
cv2.setNumThreads(1); rng=np.random.default_rng(1)
def img(w,h):
    a=cv2.resize(rng.integers(0,255,(h//16,w//16,3),np.uint8),(w,h),interpolation=cv2.INTER_CUBIC); cv2.putText(a,"Test 123",(w//8,h//2),0,w/300,(255,255,255),4,cv2.LINE_AA); return a
N=161; L=lambda a,b:[a+(b-a)*i/(N-1) for i in range(N)]
card=dict(radius=0,border=0,border_color="#F4F1EA",shadow=.5,shadow_blur=.04,shadow_offset=0); bd=dict(dim=.4,saturation=.85)
R={"tall":(img(1200,1600),dict(presentation="tall",interpolation="default",card=card,backdrop=bd,track=dict(zoom=L(.78,.88),cx=[.5],cy=L(.4996,.5007),rot=[0],ox=[0],oy=[0],alpha=[1],bg_blur=[30],bg_zoom=L(1.1,1.18)))),
   "full":(img(2400,1500),dict(presentation="full",interpolation="default",backdrop=bd,track=dict(zoom=L(1.0,1.15),cx=L(.5,.52),cy=[.5])))}
if __name__=="__main__":
    for k,(im,c) in R.items():
        t=time.process_time(); r=CameraPathRenderer(im,CameraPath.model_validate(c),1920,1080,N); a=time.process_time(); n=30
        for i in range(n): f=r.frame(i)
        b=time.process_time(); print("%-5s Vorbereitung %.2f s | %.1f ms je Bild -> %.1f s CPU je Clip"%(k,a-t,(b-a)/n*1000,(b-a)/n*N))
        if k=="tall":
            st=r.state(10); m=camera_matrix(zoom=st["zoom"],cx=st["cx"],cy=st["cy"],rot=0,ox=0,oy=0,src_w=r.src_w,src_h=r.src_h,width=1920,height=1080,sprite=r.sprite)
            def tm(l,fn,n=15):
                t=time.process_time(); 
                for _ in range(n): x=fn()
                print("     %-22s %.1f ms"%(l,(time.process_time()-t)/n*1000)); return x
            fg=tm("warp 4 Kanaele",lambda:cv2.warpAffine(r.sprite.pixels,m,(1920,1080),flags=r.flag,borderMode=cv2.BORDER_CONSTANT,borderValue=(0,0,0,0)))
            al=tm("alpha",lambda:np.clip(fg[:,:,3:4],0,1)*1.0); co=tm("farbe",lambda:fg[:,:,:3]*1.0); z=[0]
            def bg(): z[0]+=1; return r.backdrop.frame(30,1.1+z[0]*.001)
            b2=tm("hintergrund",bg); o=tm("mischen",lambda:co+b2*(1.0-al)); tm("uint8",lambda:np.clip(o,0,255).astype(np.uint8)); print("     sprite",r.sprite.pixels.shape,"deckend %.0f %%"%(100*(fg[:,:,3]>=.9999).mean()),"leer %.0f %%"%(100*(fg[:,:,3]<=0).mean()))
