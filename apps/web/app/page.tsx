import { Chat } from '@/components/chat';

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ chat?: string | string[] }>;
}) {
  const { chat } = await searchParams;
  return <Chat initialChatId={typeof chat === 'string' && chat ? chat : null} />;
}
