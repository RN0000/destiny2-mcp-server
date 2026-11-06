/**
 * Plain-language hints for Bungie PlatformErrorCodes returned by item actions.
 * Numbers and identifiers are from Bungie's OpenAPI spec (Exceptions.PlatformErrorCodes,
 * github.com/Bungie-net/api); only the hint text is ours.
 */
const DESTINY_ERROR_HINTS: Record<number, string> = {
  1620: 'character not found', // DestinyCharacterNotFound
  1623: 'item not found - it may have moved; check its current location', // DestinyItemNotFound
  1632: 'item is already there', // DestinyItemAlreadyInInventory
  1634: 'character must be in orbit or a social space', // DestinyCharacterNotInTower
  1637: 'inventory is full', // DestinyInventoryFull
  1638: 'character level too low for this item', // DestinyItemFailedLevelCheck
  1639: "item requirements aren't met", // DestinyItemFailedUnlockCheck
  1640: "this item can't be equipped", // DestinyItemUnequippable
  1641: 'only one exotic weapon and one exotic armor piece can be equipped at a time', // DestinyItemUniqueEquipRestricted
  1642: 'no room in the destination: that slot holds 9 unequipped items; move one to the vault first', // DestinyNoRoomInDestination
  1648: 'only one copy of this item is allowed', // DestinyUniquenessViolation
  1654: 'you must be offline for this', // DestinyAccountMustBeOffline
  1655: 'can only be equipped in game', // DestinyCanOnlyEquipInGame
  1656: 'not possible on an equipped item; equip something else in that slot first', // DestinyCannotPerformActionOnEquippedItem
  1660: "this item can't be transferred", // DestinyItemNotTransferrable
  1663: 'Bungie forbids this action on this item', // DestinyItemActionForbidden
  1671: "can't do that here: the character must be in orbit, a social space, or offline", // DestinyCannotPerformActionAtThisLocation
  1672: 'game server is busy; try again in a moment', // DestinyThrottledByGameServer
  1673: "can't be transferred (moving it would have side effects)", // DestinyItemNotTransferrableHasSideEffects
  1674: 'item is locked', // DestinyItemLocked
  1676: "that plug isn't allowed in this socket", // DestinyFailedPlugInsertionRules
  1677: 'socket not found', // DestinySocketNotFound
  1678: "this socket can't be changed through the API", // DestinySocketActionNotAllowed
  1679: 'that plug is already in this socket', // DestinySocketAlreadyHasPlug
  1680: "that plug isn't unlocked", // DestinyPlugItemNotAvailable
};

export function destinyErrorHint(code: number | undefined): string | undefined {
  return code === undefined ? undefined : DESTINY_ERROR_HINTS[code];
}
