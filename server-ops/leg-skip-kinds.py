# Add steps to a free provider's skip list (knob skipKinds, read live). 2026-12-22. usage: leg-skip-kinds.py <leg> kind,kind [note] | --undo <leg>
import json,os,sys,shutil,time
R="/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"; undo=sys.argv[1]=="--undo"; leg=sys.argv[2 if undo else 1]; f=R+"vf-%s.json"%leg; b=R+"backups/vf-%s.json.before-skip-20261222"%leg
if undo: d=json.load(open(b))
else:
    d=json.load(open(f)); os.makedirs(R+"backups",exist_ok=True)
    if not os.path.exists(b): shutil.copy2(f,b)
    k=d.get("skipKinds") or []; d["skipKinds"]=k+[x for x in sys.argv[2].split(",") if x not in k]
    if len(sys.argv)>3: d["_note_skip_20261222"]=sys.argv[3]
st=os.stat(f); t=f+".tmp"; json.dump(d,open(t,"w"),indent=1); os.chown(t,st.st_uid,st.st_gid); os.chmod(t,st.st_mode&0o777); os.replace(t,f); print(leg,json.load(open(f)).get("skipKinds"))
