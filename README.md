# ChessLearn – kā palaist savā domēnā

Rezultāts: **https://chesslearn.vecumniekukauss.com** (lielie burti adresē nav svarīgi – strādās arī `ChessLearn.vecumniekukauss.com`).

## Kas ir šajā mapē

| Fails | Kas tas ir |
|---|---|
| `public/index.html` | Visa mājaslapa (viens HTML fails) |
| `src/index.js` | Serveris online spēlēm: spēlētāju meklēšana pēc Elo, gājienu pārbaude, pulksteņi |
| `src/engine.js` | Šaha noteikumi serverim |
| `wrangler.jsonc` | Cloudflare iestatījumi (te ir arī adrese `chesslearn.vecumniekukauss.com`) |

## Pirmā palaišana (vienreiz, ~10 min)

1. **Instalē Node.js** (LTS versiju) no https://nodejs.org un pārstartē datoru.
2. **Izpako šo ZIP** kādā mapē, piemēram `Dokumenti\chesslearn`.
3. **Atver termināli šajā mapē.** Windows: atver mapi, ar peles labo pogu tukšā vietā → *Open in Terminal* (vai PowerShell).
4. Ieraksti un nospied Enter:
   ```
   npm install
   ```
5. Pieslēdzies Cloudflare (atvērsies pārlūks, nospied *Allow*):
   ```
   npx wrangler login
   ```
6. Augšupielādē:
   ```
   npx wrangler deploy
   ```
   Wrangler pats izveidos apakšdomēnu `chesslearn.vecumniekukauss.com`, jo domēns `vecumniekukauss.com` jau ir tavā Cloudflare kontā.
7. Pagaidi 1–5 minūtes (Cloudflare izveido HTTPS sertifikātu) un atver **https://chesslearn.vecumniekukauss.com**.

> Ja 6. solī parādās kļūda, ka DNS ieraksts `chesslearn` jau eksistē: Cloudflare panelī → vecumniekukauss.com → **DNS** → izdzēs ierakstu `chesslearn` un palaid `npx wrangler deploy` vēlreiz.

## Kā atjaunināt lapu vēlāk

Aizvieto `public/index.html` ar jauno versiju un palaid:
```
npx wrangler deploy
```

## Izmēģināt savā datorā (nav obligāti)

```
npx wrangler dev
```
Tad atver http://localhost:8787 divos dažādos pārlūkos (vai vienā parastajā un vienā inkognito logā) un abos spied **Online → Meklēt spēli**.

## Labi zināt

- Viss darbojas ar Cloudflare **bezmaksas** plānu (Workers + Durable Objects).
- Online spēles strādā tikai uz īstās adreses (ne Claude priekšskatījumā).
- Progress, Elo un profili glabājas katra lietotāja pārlūkā. Elo sākas ar 200 visiem.
- Pretinieku meklē ar līdzīgu Elo; jo ilgāk gaidi, jo plašāks meklēšanas loks.
- Ja spēlētājs aizver lapu, viņam ir 40 sekundes atgriezties, citādi viņš zaudē.
- Ja cita apakšdomēna vajag, nomaini adresi failā `wrangler.jsonc` (rinda `"pattern"`) un failā `public/index.html` meklē `chesslearn.vecumniekukauss.com`.
OK
OK2
ok3
ok4
ok5
ok6
