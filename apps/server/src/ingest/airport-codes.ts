/**
 * Airport codes that differ between sources. `airport.iata` holds the code used in the T-100 files.
 * Checked against T-100 for July 2025 to June 2026 and the 2025 FAA forecast.
 */

/** Newer code to the one we store. Without this, a renamed airport's history splits in two. */
const RENAMED: Record<string, string> = {
  DJT: 'PBI', // Palm Beach: BTS open data says DJT, while the T-100 files and the FAA say PBI.
};

/** T-100 code to FAA location ID, for airports where they differ. */
export const FAA_CODES: Record<string, string> = {
  AZA: 'IWA', // Mesa Gateway, AZ
  BLD: 'BVU', // Boulder City, NV
  CLD: 'CRQ', // Carlsbad, CA
  EMK: 'ENM', // Emmonak, AK
  FCA: 'GPI', // Kalispell, MT
  FRD: 'FHR', // Friday Harbor, WA
  GUF: 'JKA', // Gulf Shores, AL
  HHH: 'HXD', // Hilton Head, SC
  JRV: 'RVR', // Ceiba, PR
  KLW: 'AKW', // Klawock, AK
  MQT: 'SAW', // Marquette, MI
  SCE: 'UNV', // State College, PA
  SCF: 'SDL', // Scottsdale, AZ
  SPN: 'GSN', // Saipan
  TIQ: 'TNI', // Tinian
  USA: 'JQF', // Concord, NC
  YUM: 'NYL', // Yuma, AZ
};

export function storedCode(code: string): string {
  return RENAMED[code] ?? code;
}
