import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { readOnlyReasonText, type ReadOnlyReason } from "../foreman-presentation";

// Adapted from DesignMe Soft composer, pinned at commit
// 4af23ba27e97c8df09dd8acde2e8dd5f71e11771 (components/composer.md).
// Factory decisions: no attachments, model picker, context picker or edit
// modes; it keeps the growing text box, the single send/stop target and the
// visible recipient, and adds the IME composition guard upstream lacks. Enter
// submits, Shift+Enter adds a line; a composing input never submits.

export interface SoftComposerProps {
  readonly label: string | null;
  readonly draft: string;
  readonly readOnlyReason: ReadOnlyReason | null;
  readonly sending: boolean;
  readonly refusal: string | null;
  readonly onChangeDraft: (text: string) => void;
  readonly onSend: () => void;
}

export function SoftComposer(props: SoftComposerProps) {
  const composing = signal(false);
  const blocked = () => props.readOnlyReason !== null;
  const empty = () => props.draft.trim() === "";
  const send = () => {
    // A pending message keeps the input locked until the transport delivers a
    // terminal receipt; no timer or local retry can unlock it.
    if (blocked() || composing() || empty() || props.sending) return;
    props.onSend();
  };
  // `If`, not a fragment: a fragment remounts the input on every draft change
  // and the next keystrokes are lost.
  return (
    <If when={props.label}>
      {(label) => (
        <View class="gap-1 px-3 pb-2 pt-1">
          {props.readOnlyReason !== null ? (
            <Text testID="composer-readonly" class="text-(length:--text-label) text-warn">
              {readOnlyReasonText(props.readOnlyReason)}
            </Text>
          ) : null}
          {props.refusal !== null ? (
            <Text testID="composer-refusal" class="text-(length:--text-label) text-warn">
              {`发送被拒绝:${props.refusal}。草稿已保留，未自动重试。`}
            </Text>
          ) : null}
          {props.sending ? (
            <Text testID="composer-pending" class="text-(length:--text-label) text-ink-faint">
              已发出 · 等待接收回执
            </Text>
          ) : null}
          <View class="gap-1 rounded-(--radius-md) border border-edge-strong bg-surface-raised p-2 focus-within:border-accent">
            <Input
              testID="composer-input"
              accessibilityLabel={`回复给 ${label()}`}
              multiline
              submitBehavior="submit"
              value={props.draft}
              readonly={blocked() || props.sending}
              placeholder={
                props.sending
                  ? "等待回执后可继续留言"
                  : blocked()
                    ? "当前仅可查看记录"
                    : "给 Foreman 留言…"
              }
              class="min-h-[40px] w-full px-1 py-1 text-(length:--text-copy) text-ink"
              onChange={(event) => props.onChangeDraft(event.value)}
              onCompositionChange={(event) => composing.set(event.composing)}
              onSubmit={send}
            />
            <View class="flex-row items-center justify-between gap-2">
              <Text testID="composer-recipient" class="text-(length:--text-label) text-ink-faint">
                {`发给 ${label()}`}
              </Text>
              <Button
                testID="composer-send"
                accessibilityLabel={`发送给 ${label()}`}
                disabled={blocked() || props.sending || empty()}
                onPress={send}
                class="min-h-9 min-w-9 items-center justify-center rounded-(--radius-full) bg-accent px-2 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40"
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">发送</Text>
              </Button>
            </View>
          </View>
        </View>
      )}
    </If>
  );
}
