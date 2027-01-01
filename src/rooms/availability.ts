/**
 * find_client_available_rooms and compare_player_room_list (common/room_packets.c:1388-1497): filters the room
 * directory down to what one client is sent, from users_new/main.c's login sequence and room_new/server_code.c's
 * send_room_list_to_client alike. A room is kept when all of these hold:
 *
 *  - minimum_caste <= caste <= maximum_caste (a plain comparison: a maximum of -1 hides the
 *    room from everyone, it doesn't mean "no maximum");
 *  - the room's country code is 0 or the client's own;
 *  - a tournament room admits the player (db/tournamentStore.ts canEnterRoom);
 *  - the room supports the client's application;
 *  - demo rooms (rooms/demoRooms.ts): a demo client sees only them, any other client none.
 *
 * DEVIATION: admins and Bungie employees see every room their application supports
 * (`allowAllRooms`, decided 2026-09-27). userd computes the same bypass (main.c:1370-1373), but
 * find_client_available_rooms() overwrites it with `allow_all_rooms = FALSE` before using it,
 * and even unoverwritten it would only have skipped the caste check. Here it skips the caste,
 * country and tournament checks, so staff can enter allow-listed and hidden rooms. The
 * application check stays (a client can't use another game's room), and so does the cap.
 * Staff also skip the demo-room rule, from either kind of client.
 *
 * The kept rooms are sorted and cut to MAXIMUM_ROOMS_PER_PLAYER. DEVIATION: a new player (a guest or a caste
 * in NEW_PLAYER_MINIMUM_CASTE..NEW_PLAYER_MAXIMUM_CASTE) gets the NEW_PLAYER_ROOMS that are live, allowed
 * and not full first, in id order - the client tries the first room of the list - and they survive the cut.
 */

import { RoomType } from '../types';
import { isDemoRoom, isRankedRoom } from './demoRooms';
import { isLoopbackHost } from '../net/ipv4';
import { MAXIMUM_ROOMS_PER_PLAYER } from '../protocol/constants';
import { gamesWithScores } from '../db/scoreSets';
import { DEFAULT_ROOM_LIST_POLICY, NEW_PLAYER_MAXIMUM_CASTE, NEW_PLAYER_MINIMUM_CASTE } from './roomDefaults';
import type { ClientRoomFilter, GameName, PlayerRecord, PlayerRoomListContext, RoomInfo, RoomListPlayer, RoomListPolicy, RoomRegistration, RosterRoomTest } from '../types';

/** findClientAvailableRooms for one player: the caste and the admin/employee bypass come from
 * their record (a guest has neither: caste 0, as the original's zeroed player datum gives, and
 * no bypass), application type, country code,
 * and the advertised host (net/advertisedHost.ts) from their login. Shared by userd's
 * login-time list and the in-room refreshes (RoomLinkServer) so both apply exactly the same
 * rules. */
/** The room-list view of a whole record (a login, the site's room picker). */
export function roomListPlayerOf(player: PlayerRecord): RoomListPlayer {
  const rankedCastes: Partial<Record<GameName, number>> = {};
  for (const game of gamesWithScores(player)) rankedCastes[game] = player.scores[game]!.rankedScore.rank;
  return { playerId: player.playerId, roomId: player.roomId, isAdmin: player.isAdmin, isBungieEmployee: player.isBungieEmployee, rankedCastes };
}

export function findPlayerAvailableRooms(
  rooms: RoomRegistration[],
  player: RoomListPlayer | undefined,
  context: PlayerRoomListContext,
  testRosterRoom: RosterRoomTest,
  policy: RoomListPolicy = DEFAULT_ROOM_LIST_POLICY,
): RoomInfo[] {
  const filter = {
    applicationType: context.applicationType,
    // No set for the game: an empty set's caste, 0.
    caste: player?.rankedCastes[context.game] ?? 0,
    countryCode: context.countryCode,
    playerId: player?.playerId,
    allowAllRooms: player ? player.isAdmin || player.isBungieEmployee : false,
    isDemo: context.isDemo,
  };
  const available = findClientAvailableRooms(rooms, filter, testRosterRoom, policy);
  const { advertisedHost } = context;
  if (advertisedHost === undefined) return available;
  // an in-process room registered from 127.0.0.1, which only this machine can reach. A
  // room that registered from another (trusted) machine keeps that address, like room->host.
  return available.map((room) => (isLoopbackHost(room.host) ? { ...room, host: advertisedHost } : room));
}

export function findClientAvailableRooms(
  rooms: RoomRegistration[],
  client: ClientRoomFilter,
  testRosterRoom: RosterRoomTest,
  policy: RoomListPolicy = DEFAULT_ROOM_LIST_POLICY,
): RoomInfo[] {
  const newPlayer = client.caste >= NEW_PLAYER_MINIMUM_CASTE && client.caste <= NEW_PLAYER_MAXIMUM_CASTE;
  /** A new-player room with space left: the ones put first for a new player. */
  const landing = ({ entry, playerCount }: RoomRegistration): boolean =>
    newPlayer && policy.newPlayerRooms.includes(entry.roomId) && playerCount < (entry.maximumPlayers ?? policy.defaultMaximumPlayers);
  return rooms
    .filter(({ entry }) => {
      if (!client.allowAllRooms) {
        if (isDemoRoom(entry.roomId) !== client.isDemo) return false;
        if (!(entry.minimumCaste <= client.caste && client.caste <= entry.maximumCaste)) return false;
        if (entry.countryCode !== 0 && entry.countryCode !== client.countryCode) return false;
        if (entry.tournamentRoom !== 0 && !testRosterRoom(client.playerId, entry.roomId)) return false;
      }
      return (entry.applicationFlags & client.applicationType) !== 0;
    })
    .sort((a, b) => Number(landing(b)) - Number(landing(a)) || (landing(a) ? a.entry.roomId - b.entry.roomId : comparePlayerRoomList(a, b)))
    .slice(0, MAXIMUM_ROOMS_PER_PLAYER)
    .map((room) => toRoomInfo(room));
}

/** compare_player_room_list: country code descending (so the client's own country comes before
 * the country-0 rooms), tournament rooms first, minimum caste descending, then room id
 * descending. The original's comment says "maximum caste"; the code compares the minimum. */
function comparePlayerRoomList({ entry: room1 }: RoomRegistration, { entry: room2 }: RoomRegistration): number {
  return (
    room2.countryCode - room1.countryCode ||
    Number(room2.tournamentRoom !== 0) - Number(room1.tournamentRoom !== 0) ||
    room2.minimumCaste - room1.minimumCaste ||
    room2.roomId - room1.roomId
  );
}

function toRoomInfo(room: RoomRegistration): RoomInfo {
  const roomType = room.entry.tournamentRoom !== 0 ? RoomType.Tournament : isRankedRoom(room.entry) ? RoomType.Ranked : RoomType.Unranked;
  return {
    roomId: room.entry.roomId,
    playerCount: room.playerCount,
    host: room.host,
    port: room.port,
    gameCount: room.gameCount,
    roomType,
    films: room.entry.films,
  };
}
