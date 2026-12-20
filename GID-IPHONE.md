# JNS : mete l sou entènèt GRATIS, tout sou iPhone

Ou bezwen 3 kont gratis : Turso (done yo), GitHub (fichye yo), Render (sit la).
Pandan w ap travay, kenbe 2 onglè Safari louvri epi chanje ant yo.
Konsèy : si yon paj mal afiche, peze "Aa" nan ba adrès la → "Demander le site web pour ordinateur".

## 0. Prepare fichye yo

1. Louvri **JNS-iphone.zip** nan app **Fichiers**. Peze sou li yon fwa : li ekstrè yon dosye `JNS-iphone`.
2. Ou dwe wè 10 fichye ladan l (server.js, app.js, index.html, ...).

## 1. Turso (baz done a)

1. Nan Safari : **turso.tech** → kreye yon kont.
2. Kreye yon baz done ki rele `jns`.
3. Kopye **URL** li a (li kòmanse ak `libsql://`) epi kole l nan **Notes**.
4. Kreye yon **token** (Generate token), kopye l, kole l nan Notes.
   **Pa janm pataje token an** (ni nan chat la).

## 2. GitHub (fichye yo)

1. **github.com** → kreye yon kont → konfime imèl ou.
2. Kreye yon nouvo depo (repository) ki rele `jns`. Chwazi **Private**.
3. Nan paj depo a vid la, peze **"uploading an existing file"**.
4. Peze **"choose your files"** → **Parcourir** → dosye `JNS-iphone` la → **Sélectionner** (anlè adwat) → chwazi **tout** fichye yo.
5. Tann yo fin chaje, epi peze **Commit changes**.
6. Verifye ke ou wè 10 fichye nan depo a, tout nan menm nivo (pa gen dosye).

## 3. Render (sit la ki mache)

1. **render.com** → kreye yon kont ak **GitHub** epi bay aksè a depo `jns` la.
2. **New +** → **Web Service** → chwazi depo `jns` la.
3. Mete sa yo :
   - Language : **Node**
   - Build Command : `npm install`
   - Start Command : `npm start`
   - Instance Type : **Free**
4. Nan **Environment Variables**, ajoute 4 varyab :
   - `TURSO_DATABASE_URL` = URL Turso a
   - `TURSO_AUTH_TOKEN` = token Turso a
   - `JNS_SECRET` = nenpòt long fraz sekrè ou envante (pa mwens pase 30 karaktè, pa pataje l)
   - `TRUST_PROXY` = `1`
5. Peze **Deploy**. Tann kèk minit jiskaske ou wè "Live".
6. Render ba w yon lyen tankou `https://jns-xxxx.onrender.com`. Se lyen sa a ou voye bay zanmi ou yo.

Tès rapid : louvri `lyen-ou/api/health`. Ou dwe wè `{"ok":true}`.

## 4. Mete JNS sou ekran dakèy

1. Louvri lyen an nan **Safari**.
2. Peze Pataje (kare ak flèch) → **Sur l'écran d'accueil**.
3. JNS parèt tankou yon aplikasyon, ak logo ou a.

## Sa pou w konnen (vèsyon gratis)

- Apre 15 minit san moun ki itilize l, sit la dòmi. Premye moun ki louvri l apre sa tann anviwon 1 minit.
- Mesaj yo pa pèdi, yo nan Turso.
- Render ba w 750 èdtan gratis pa mwa.
- Pa gen verifikasyon nimewo pa SMS ni rekiperasyon modpas.
