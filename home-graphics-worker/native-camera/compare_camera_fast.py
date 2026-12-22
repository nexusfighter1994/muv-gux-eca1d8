import sys,time; sys.path[:0]=[r"E:/VidForgeHomeBoost/vf-custom/home-graphics-worker/native-camera"]
import bench as B, numpy as np, cv2; from camera_native import CameraPath,CameraPathRenderer; from camera_fast import FastRenderer
N=161; L=B.L; C=dict; cases={"tall":B.R["tall"]}
cases["card rund+rand"]=(B.img(1600,1000),C(presentation="card",interpolation="best",card=dict(radius=.05,border=.02,border_color="#F4F1EA",shadow=.55,shadow_blur=.06,shadow_offset=.025),backdrop=B.bd,track=dict(zoom=L(.6,.75),cx=L(.48,.52),cy=[.5],bg_zoom=L(1.05,1.2),bg_blur=[28])))
cases["card klein+versatz"]=(B.img(900,900),C(presentation="card",card=dict(radius=.03),backdrop=dict(dim=.2),track=dict(zoom=L(.45,.5),ox=L(-.1,.1),oy=[.05],bg_zoom=[1.12])))
cases["flache farbe"]=(B.img(1000,1500),C(presentation="tall",card=dict(shadow=0),backdrop=dict(color="#203040"),track=dict(zoom=L(.5,.6))))
cases["drehung (alt)"]=(B.img(1200,1200),C(presentation="card",track=dict(zoom=[.6],rot=L(-2,2))))
cases["full"]=B.R["full"]
al=np.dstack([B.img(800,1000),np.full((1000,800),255,np.uint8)]); cv2.circle(al,(400,500),100,(0,0,0,0),-1); cases["png mit loch"]=(al,C(presentation="card",track=dict(zoom=L(.5,.6))))
for k,(im,c) in cases.items():
    p=CameraPath.model_validate(c); o=CameraPathRenderer(im,p,1920,1080,N); f=FastRenderer(im,p,1920,1080,N); T=[0,0]; mx=0; mse=[]; far=0
    for i in (0,1,37,80,123,160):
        t=time.process_time(); a=o.frame(i); u=time.process_time(); b=f.frame(i); w=time.process_time(); T[0]+=u-t; T[1]+=w-u
        d=np.abs(a.astype(np.int16)-b); mx=max(mx,int(d.max())); mse.append(float((d.astype(np.float64)**2).mean())); far+=int((d>3).sum())
    m=max(mse); print("%-20s %6.1f -> %5.1f ms je Bild (%.1fx) | groesste Abweichung %d/255, >3 Stufen: %d Pixel, PSNR >= %.1f dB, schnell %d/6"%(k,T[0]/6*1000,T[1]/6*1000,T[0]/T[1],mx,far,99 if m==0 else 10*np.log10(65025/m),f.fast_frames))
