/**
 * How far a person has come, furthest first wins: won > booked > replied > in_outreach > ready > found.
 * Core computes it (`people.stages`); the web shows it as the stage chip next to every name.
 */
export const STAGES = ['found', 'ready', 'in_outreach', 'replied', 'booked', 'won'] as const;
export type Stage = (typeof STAGES)[number];
