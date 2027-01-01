/**
 * Zero-value factories for the score/record shapes in src/types/ - mirrors what
 * new_user()/new_order() zero-initialize in the original (users.c/orders.c).
 */

import { NUMBER_OF_TRACKED_OPPONENTS } from './constants';
import type { OrderRecord, PlayerRecord, RgbColor, ScoreDatum } from '../types';

export function createScoreDatum(): ScoreDatum {
  return {
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    ties: 0,
    damageInflicted: 0,
    damageReceived: 0,
    unitsKilled: 0,
    unitsLost: 0,
    disconnects: 0,
    points: 0,
    rank: 0,
    highestPoints: 0,
    highestRank: 0,
    numericalRank: 0,
  };
}

function createDefaultColor(): RgbColor {
  return { red: 0, green: 0, blue: 0, flags: 0 };
}

export function createPlayerRecord(playerId: number, login: string, password: string): PlayerRecord {
  return {
    playerId,
    login: login.toLowerCase(),
    password,
    isBungieEmployee: false,
    isAccountKiosk: false,
    isAdmin: false,
    isBanned: false,
    lastLoginIpAddress: 0,
    lastLoginTime: 0,
    lastGameTime: 0,
    lastRankedGameTime: 0,
    roomId: 0,
    buddies: [],
    orderIndex: 0,
    iconIndex: 0,
    name: login,
    teamName: '',
    primaryColor: createDefaultColor(),
    secondaryColor: createDefaultColor(),
    city: '',
    state: '',
    country: '',
    quote: '',
    bannedTime: 0,
    banDuration: 0,
    timesBanned: 0,
    countryCode: 0,
    lastOpponents: new Array(NUMBER_OF_TRACKED_OPPONENTS).fill(0),
    scores: {},
    gameTypeFlags: 0,
    buildVersion: 0,
  };
}

export function createOrderRecord(
  orderId: number,
  name: string,
  maintenancePassword: string,
  memberPassword: string,
  url: string,
  contactEmail: string,
  motto: string,
  color = '',
): OrderRecord {
  return {
    orderId,
    foundingDate: Math.floor(Date.now() / 1000),
    name,
    maintenancePassword,
    memberPassword,
    url,
    contactEmail,
    motto,
    color,
    founderId: 0,
    scores: {},
    deleted: false,
    initialDateBelowThreeMembers: 0,
  };
}
