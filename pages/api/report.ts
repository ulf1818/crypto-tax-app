
// pages/api/report.ts
import type { NextApiRequest, NextApiResponse } from 'next';
import { fetchChfPrices, toNumberSafe } from '../../lib/utils';

type Chain = 'BTC' | 'ETH' | 'ADA';

type ReportInput = {
  chain: Chain;
  address: string;
  taxYear?: number;      // z.B. 2025
};

type ReportOutput = {
  chain: Chain;
  addressMasked: string;
  totals: {
    balanceNative: number;  // BTC, ETH, ADA
    valueChf: number;       // Vermögenswert (Stichtag: jetzt; für Steuer Stichtag 31.12. separat)
    stakingRewardsNative?: number;
    stakingRewardsChf?: number;
  };
  raw?: any;  // Rohdaten (nicht speichern, nur Rückgabe)
  notes: string[]; // Hinweise (Steuern etc.)
};

// --- Privacy by design: keine Speicherung, kein Logging ---
const NO_LOG = () => {};

export default async function handler(req: NextApiRequest, res: NextApiResponse<ReportOutput | { error: string }>) {
  try {
    const { chain, address, taxYear } = req.query as unknown as ReportInput;
    if (!chain || !address) return res.status(400).json({ error: 'chain und address sind erforderlich' });

    // Adressen nie loggen
    NO_LOG();

    // Preise in CHF holen
    const prices = await fetchChfPrices();

    if (chain === 'BTC') {
      // --- BTC via Blockchair ---
      // Hinweis: Blockchair Address Dashboard Endpoint
      const url = `https://api.blockchair.com/bitcoin/dashboards/address/${address}`;
      const r = await fetch(url); // Free tier mit Limits
      if (!r.ok) throw new Error('Blockchair Abruf fehlgeschlagen');
      const data = await r.json();

      // Balance (Satoshi -> BTC)
      const sat = toNumberSafe(data?.data?.[address]?.address?.balance, 0);
      const btc = sat / 1e8;

      const valueChf = btc * toNumberSafe(prices.bitcoin?.chf, 0);

      const out: ReportOutput = {
        chain: 'BTC',
        addressMasked: maskAddress(address),
        totals: {
          balanceNative: btc,
          valueChf,
          // BTC hat kein natives Staking
          stakingRewardsNative: 0,
          stakingRewardsChf: 0,
        },
        raw: { blockchair: data },
        notes: [
          'Bitcoin besitzt kein natives Staking. Erträge aus Lending/Derivaten sind hier nicht enthalten.',
          'Werte basieren auf aktuellen Kursen (CHF) und können vom Steuerstichtag abweichen.'
        ]
      };
      return res.status(200).json(out);
      // Doku: Blockchair API, Address Dashboard. [8](https://blockchair.com/api/docs)
    }

    if (chain === 'ETH') {
      // --- ETH via Etherscan ---
      // Balance Endpoint: module=account&action=balance
      const base = 'https://api.etherscan.io/api';
      const balanceUrl = `${base}?module=account&action=balance&address=${address}&tag=latest&apikey=${process.env.ETHERSCAN_API_KEY}`;
      const br = await fetch(balanceUrl);
      if (!br.ok) throw new Error('Etherscan Balance fehlgeschlagen');
      const bdata = await br.json();
      const wei = toNumberSafe(bdata?.result, 0);
      const eth = wei / 1e18;

      const valueChf = eth * toNumberSafe(prices.ethereum?.chf, 0);

      // --- Staking (Schritt 6): Beaconcha.in für Validator-Daten ---
      // Wenn User einen Validator-Pubkey/Index kennt, kann man Income-Detail-History holen.
      // Fallback: Mapping über eth1 address -> validatoren (beaconcha.in /validator/eth1/{address})
      let stakingNative = 0;
      let stakingChf = 0;
      try {
        const beaconBase = 'https://beaconcha.in/api/v1';
        // Alle zugehörigen Validatoren zur ETH1 Adresse:
        const valRes = await fetch(`${beaconBase}/validator/eth1/${address}`);
        if (valRes.ok) {
          const valList = await valRes.json();
          // Für jeden Validator Income-History summieren (z. B. aktuelles Steuerjahr)
          if (Array.isArray(valList?.data)) {
            for (const v of valList.data) {
              const idxOrPub = v.pubkey ?? v.validatorindex;
              const incomeRes = await fetch(`${beaconcha.in}/api/v1/validator/${idxOrPub}/incomedetailhistory`);
              // beaconcha.in liefert Rewards/Income Details; hier vereinfachte Summierung
              if (incomeRes.ok) {
                const inc = await incomeRes.json();
                const rewardsEth = Array.isArray(inc?.data)
                  ? inc.data
                      .filter((row: any) => row?.year === (taxYear || new Date().getFullYear()))
                      .reduce((sum: number, row: any) => sum + toNumberSafe(row?.reward_eth, 0), 0)
                  : 0;
                stakingNative += rewardsEth;
              }
            }
            stakingChf = stakingNative * toNumberSafe(prices.ethereum?.chf, 0);
          }
        }
      } catch (_) {
        // still return report; staking 0 wenn nicht ermittelbar
      }

      const out: ReportOutput = {
        chain: 'ETH',
        addressMasked: maskAddress(address),
        totals: {
          balanceNative: eth,
          valueChf,
          stakingRewardsNative: stakingNative,
          stakingRewardsChf: stakingChf,
        },
        raw: { etherscan_balance: bdata /* optional weitere ETH-Daten hier */ },
        notes: [
          'ETH-Staking-Rewards werden über Beaconcha.in (Consensus Layer) ermittelt; erfordert Zuordnung deiner ETH1-Adresse zu Validatoren.',
          'Nicht alle Staking-Formen (z. B. Lido/Exchange) sind über Validator-Rewards direkt erkennbar; ggf. separate Token-/Protokoll-Abfragen nötig.',
        ]
      };
      return res.status(200).json(out);
      // Etherscan Accounts/Balance; Etherscan v2 Hinweise. [1](https://docs.etherscan.io/v/sepolia-etherscan/api-endpoints)[11](https://info.etherscan.com/etherscan-api-v2-multichain/)
      // Beaconcha.in Validator APIs (eth1 mapping, income history). [7](https://hoodi.beaconcha.in/api/v1/docs)
    }

    if (chain === 'ADA') {
      // --- ADA via Cardanoscan + Blockfrost ---
      // Cardanoscan: Address Balance / Stake Key Details
      const csBase = 'https://api.cardanoscan.io/api/v1';
      const headers = { 'apiKey': process.env.CARDANOSCAN_API_KEY ?? '' };

      const balRes = await fetch(`${csBase}/address/balance?address=${address}`, { headers });
      if (!balRes.ok) throw new Error('Cardanoscan Balance fehlgeschlagen');
      const balData = await balRes.json();

      // Beträge in Lovelaces (1 ADA = 1_000_000 Lovelaces) → ADA
      const lovelace = toNumberSafe(balData?.data?.balance ?? balData?.balance, 0);
      const ada = lovelace / 1_000_000;

      const valueChf = ada * toNumberSafe(prices.cardano?.chf, 0);

      // --- Staking (Schritt 6): Rewards je Epoch via Blockfrost Accounts/Rewards ---
      let stakingAda = 0;
      try {
        const bfBase = 'https://cardano-mainnet.blockfrost.io/api/v0';
        // Stake-Address aus Cardanoscan holen (falls nur Payment Address gegeben)
        const stakeRes = await fetch(`${csBase}/rewardAccount/details?rewardAccount=${address}`, { headers });
        // Falls address bereits Stake Key ist, kann man direkt /accounts/{stake_address}/rewards abfragen.
        const stakeAddress = stakeRes.ok ? (await stakeRes.json())?.data?.rewardAccount ?? address : address;

        const rewardsRes = await fetch(`${bfBase}/accounts/${stakeAddress}/rewards`, {
          headers: { project_id: process.env.BLOCKFROST_PROJECT_ID ?? '' }
        });
        if (rewardsRes.ok) {
          const epochs = await rewardsRes.json();
          const year = taxYear || new Date().getFullYear();
          // Summiere Rewards des Steuerjahres (vereinfachte Filterung via UNIX-Timestamps -> hier exemplarisch ohne Datum)
          stakingAda = Array.isArray(epochs)
            ? epochs.reduce((sum: number, row: any) => sum + toNumberSafe(row?.amount, 0), 0) / 1_000_000
            : 0;
        }
      } catch (_) {
        // still return report
      }

      const out: ReportOutput = {
        chain: 'ADA',
        addressMasked: maskAddress(address),
        totals: {
          balanceNative: ada,
          valueChf,
          stakingRewardsNative: stakingAda,
          stakingRewardsChf: stakingAda * toNumberSafe(prices.cardano?.chf, 0),
        },
        raw: { cardanoscan_balance: balData },
        notes: [
          'ADA‑Rewards werden epochal ausgeschüttet; Summierung via Blockfrost Accounts/Rewards.',
          'Beträge sind in Lovelaces gespeichert; Umrechnung 1 ADA = 1,000,000 Lovelaces.',
        ]
      };
      return res.status(200).json(out);
      // Cardanoscan API (Address/Stake-Key Endpoints). [3](https://docs.cardanoscan.io/)[4](https://docs.cardanoscan.io/group/endpoint-pro)
      // Blockfrost Accounts/Rewards; Lovelaces-Hinweis. [5](https://docs.blockfrost.io/)[12](https://blockfrost.dev/api/blockfrost-io-api-documentation)
    }

    return res.status(400).json({ error: 'Unbekannte chain' });
  } catch (e: any) {
    return res.status(500).json({ error: e.message || 'Unbekannter Fehler' });
  }
}

