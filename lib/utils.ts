
// lib/utils.ts

/** Adresse anonymisieren: z.B. erste 6, letzte 5 Zeichen sichtbar */
export function maskAddress(addr: string, head = 6, tail = 5) {
  if (!addr) return '';
  if (addr.length <= head + tail) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

/** Zahl sicher parsen */
export function toNumberSafe(v: any, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** CHF Preise holen (bitcoin, ethereum, cardano) */
export async function fetchChfPrices() {
  const url = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,cardano&vs_currencies=chf';
  const res = await fetch(url, {
    headers: {
      // bei Bedarf: 'x-cg-demo-api-key': process.env.COINGECKO_API_KEY ?? ''
    }
  });
  if (!res.ok) throw new Error('CoinGecko Preisabruf fehlgeschlagen');
  return res.json(); // { bitcoin: { chf: ... }, ethereum: { chf: ... }, cardano: { chf: ... } }
}

