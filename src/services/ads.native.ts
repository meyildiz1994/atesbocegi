/**
 * AdMob: ödüllü reklam + bölge geçişinde seyrek geçiş reklamı.
 * Sıra: açılış videosu biter → Google UMP rıza formu (AB) → iOS ATT istemi → SDK başlar.
 * ATT istemi reklam SDK'sı başlamadan ve hiçbir reklam isteği yapılmadan önce gelir.
 * Kimlikler yoksa Google test reklamları kullanılır.
 */
import { AppState, Platform } from 'react-native';
import { create } from 'zustand';

import { APP_CONFIG } from '../config/app';
import { ADS_RETRY_MS } from '../config/balance';
import { canShowInterstitial } from '../game/monetization';
import { useGame } from '../game/state';
import { track } from './analytics';

type AdsModule = typeof import('react-native-google-mobile-ads');
type RewardedAd = import('react-native-google-mobile-ads').RewardedAd;
type InterstitialAd = import('react-native-google-mobile-ads').InterstitialAd;

let ads: AdsModule | null = null;
try {
  // Yerel modül yoksa (ör. Expo Go) oyun reklamsız çalışır.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ads = require('react-native-google-mobile-ads') as AdsModule;
} catch {
  ads = null;
}

const useAdsState = create<{ rewardedLoaded: boolean; privacyRequired: boolean }>(() => ({
  rewardedLoaded: false,
  privacyRequired: false,
}));

let initPromise: Promise<void> | null = null;
let rewarded: RewardedAd | null = null;
let interstitial: InterstitialAd | null = null;
let interstitialLoaded = false;

function unitIds() {
  // Test build'lerinde (TestFlight / iç test) gerçek reklam birimine tıklamak hesabı riske atar: Google test reklamları.
  if (__DEV__ || APP_CONFIG.admob.forceTestAds) {
    return { rewarded: ads!.TestIds.REWARDED, interstitial: ads!.TestIds.INTERSTITIAL };
  }
  const ids = Platform.OS === 'ios' ? APP_CONFIG.admob.ios : APP_CONFIG.admob.android;
  return {
    rewarded: ids.rewarded || ads!.TestIds.REWARDED,
    interstitial: ids.interstitial || ads!.TestIds.INTERSTITIAL,
  };
}

function loadRewarded(): void {
  if (!ads) return;
  const r = ads.RewardedAd.createForAdRequest(unitIds().rewarded);
  r.addAdEventListener(ads.RewardedAdEventType.LOADED, () => useAdsState.setState({ rewardedLoaded: true }));
  r.addAdEventListener(ads.AdEventType.ERROR, () => {
    useAdsState.setState({ rewardedLoaded: false });
    setTimeout(loadRewarded, ADS_RETRY_MS);
  });
  rewarded = r;
  r.load();
}

function loadInterstitial(): void {
  if (!ads) return;
  const i = ads.InterstitialAd.createForAdRequest(unitIds().interstitial);
  interstitialLoaded = false;
  i.addAdEventListener(ads.AdEventType.LOADED, () => {
    interstitialLoaded = true;
  });
  i.addAdEventListener(ads.AdEventType.ERROR, () => {
    interstitialLoaded = false;
    setTimeout(loadInterstitial, ADS_RETRY_MS);
  });
  i.addAdEventListener(ads.AdEventType.CLOSED, () => loadInterstitial());
  interstitial = i;
  i.load();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Uygulama gerçekten ön planda olana kadar bekler (iPad'de açılışta ve modal kapanırken "inactive" kalabiliyor). */
function waitUntilActive(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve();
  return new Promise((resolve) => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        sub.remove();
        resolve();
      }
    });
  });
}

/**
 * iOS ATT istemi. iOS/iPadOS, uygulama "active" değilken ya da başka bir pencere (UMP formu)
 * kapanırken yapılan isteği sessizce yok sayar ve durum "undetermined" kalır. Bu yüzden:
 * aktif olmayı bekle, kısa bir süre bekle, iste; hâlâ belirlenmemişse bir sonraki aktiflikte tekrar dene.
 */
async function requestTracking(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  try {
    const att = await import('expo-tracking-transparency');
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await att.getTrackingPermissionsAsync();
      if (current.status !== 'undetermined') return;
      await waitUntilActive();
      await sleep(attempt === 0 ? 800 : 1500);
      if (AppState.currentState !== 'active') continue;
      const res = await att.requestTrackingPermissionsAsync();
      track('att_result', { status: res.status, attempt });
      if (res.status !== 'undetermined') return;
    }
  } catch {
    // ATT yoksa reklamlar kişiselleştirilmeden gösterilir.
  }
}

async function doInit(): Promise<void> {
  if (!ads) return;
  let canRequest = true;
  try {
    const info = await ads.AdsConsent.gatherConsent();
    canRequest = info.canRequestAds;
    useAdsState.setState({
      privacyRequired: info.privacyOptionsRequirementStatus === ads.AdsConsentPrivacyOptionsRequirementStatus.REQUIRED,
    });
  } catch {
    // Rıza formu yüklenemezse (çevrimdışı) önceki karar geçerli; SDK kendisi kontrol eder.
  }
  // ATT, UMP kararından bağımsız olarak her iOS cihazda (henüz sorulmadıysa) bir kez sorulur.
  await requestTracking();
  if (!canRequest) return;
  await ads.default().initialize();
  loadRewarded();
  if (!useGame.getState().purchases.removeAds) loadInterstitial();
}

/** Açılış videosu bittikten sonra bir kez çağrılır (onboarding'i beklemez). */
export function initAds(): Promise<void> {
  if (!initPromise) initPromise = doInit().catch(() => undefined);
  return initPromise;
}

/** Ödüllü teklif gösterilebilir mi? "Reklamları Kaldır" sahipleri için her zaman evet. */
export function useRewardedReady(): boolean {
  const loaded = useAdsState((s) => s.rewardedLoaded);
  const removeAds = useGame((s) => s.purchases.removeAds);
  return removeAds || loaded;
}

/** Ödüllü reklam gösterir; ödül kazanılırsa true. "Reklamları Kaldır" sahipleri reklamsız alır. */
export function showRewarded(placement: string): Promise<boolean> {
  if (useGame.getState().purchases.removeAds) {
    track('ad_watched', { placement, skipped: true });
    return Promise.resolve(true);
  }
  const r = rewarded;
  if (!ads || !r || !useAdsState.getState().rewardedLoaded) return Promise.resolve(false);
  const A = ads;
  return new Promise((resolve) => {
    let earned = false;
    const offEarned = r.addAdEventListener(A.RewardedAdEventType.EARNED_REWARD, () => {
      earned = true;
    });
    const finish = () => {
      offEarned();
      offClosed();
      offError();
      useAdsState.setState({ rewardedLoaded: false });
      if (earned) track('ad_watched', { placement });
      loadRewarded();
      resolve(earned);
    };
    const offClosed = r.addAdEventListener(A.AdEventType.CLOSED, finish);
    const offError = r.addAdEventListener(A.AdEventType.ERROR, finish);
    r.show().catch(finish);
  });
}

/** Bölge geçişinde çağrılır; kurallar uygunsa geçiş reklamı gösterir. */
export async function maybeShowInterstitial(placement: 'zone' | 'timer' = 'zone'): Promise<void> {
  const s = useGame.getState();
  const now = Date.now();
  if (!interstitial || !interstitialLoaded) return;
  if (
    !canShowInterstitial({
      nowMs: now,
      playTimeSec: s.playTimeSec,
      lastInterstitialAt: s.lastInterstitialAt,
      removeAds: s.purchases.removeAds,
    })
  ) {
    return;
  }
  s.markInterstitial(now);
  interstitialLoaded = false;
  track('ad_watched', { placement: `interstitial_${placement}` });
  await interstitial.show().catch(() => undefined);
}

export function privacyOptionsRequired(): boolean {
  return useAdsState.getState().privacyRequired;
}

/** AB kullanıcıları için reklam rızasını yeniden düzenleme formu. */
export async function showPrivacyOptions(): Promise<void> {
  if (!ads) return;
  await ads.AdsConsent.showPrivacyOptionsForm().catch(() => undefined);
}
