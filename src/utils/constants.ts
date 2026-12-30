export const EMOJI = "🍯";
export const CUSTOM_EMOJI_ID = "1450060724943720600";
export const CUSTOM_EMOJI = `<:honeypot:${CUSTOM_EMOJI_ID}>`;

export const HAS_MESSAGE_INTENT = process.env.HAS_MESSAGE_INTENT === "true" || process.env.HAS_MESSAGE_INTENT === "1";

export const getStatStageCustomEmojiId = (moderatedCount: number): string => {
    if (moderatedCount <= 0) return "1587767956127883294"; // blossom for 0
    if (moderatedCount <= 9) return "1587764336745648221"; // sunflower for 1-9
    if (moderatedCount <= 49) return "1587767968916570174"; // tulip for 10-49
    if (moderatedCount <= 99) return "1587767966550859786"; // rose for 50-99
    if (moderatedCount <= 999) return "1587767958200000614"; // bouquet for 100-999
    return "1587769459966222417"; // lotus for 1000+
}
