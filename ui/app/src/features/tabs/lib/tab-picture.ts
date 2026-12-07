export const PICTURE_LIMIT = 8;

export function pictureAdmitted(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < PICTURE_LIMIT;
}
