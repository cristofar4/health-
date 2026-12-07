import sys, time
from rembg import new_session, remove
from PIL import Image
model = sys.argv[1]
s = new_session(model)
for name in sys.argv[2:]:
    t=time.time()
    im = Image.open(f"src/{name}.jpg").convert("RGB")
    im = im.resize((im.width*2//3, im.height*2//3), Image.LANCZOS) if im.width>1700 else im
    out = remove(im, session=s, alpha_matting=False)
    out.save(f"cut/{name}.{model}.png")
    print(name, model, out.size, round(time.time()-t,1),"s", flush=True)
