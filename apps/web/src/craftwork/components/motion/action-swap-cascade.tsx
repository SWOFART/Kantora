"use client";

// Action Swap Cascade from BeUI by Saurabh Chauhan
// Copyright (c) 2026 Saurabh Chauhan. Licensed under MIT: https://github.com/starc007/ui-components/blob/main/LICENSE
// Source: https://github.com/starc007/ui-components (9f19813), via craftwork.design
import {
  ActionSwapButton,
  ActionSwapIcon,
  ActionSwapText,
  type ActionSwapButtonProps,
  type ActionSwapIconProps,
  type ActionSwapTextProps,
} from "./action-swap";

export type {
  ActionSwapButtonSize,
  ActionSwapButtonVariant,
  ActionSwapItem,
} from "./action-swap";

export type ActionSwapCascadeButtonProps = Omit<ActionSwapButtonProps, "animation">;
export type ActionSwapCascadeTextProps = Omit<ActionSwapTextProps, "animation">;
export type ActionSwapCascadeIconProps = Omit<ActionSwapIconProps, "animation">;

export function ActionSwapCascadeButton(props: ActionSwapCascadeButtonProps) {
  return <ActionSwapButton {...props} animation="cascade" />;
}

export function ActionSwapCascadeText(props: ActionSwapCascadeTextProps) {
  return <ActionSwapText {...props} animation="cascade" />;
}

export function ActionSwapCascadeIcon(props: ActionSwapCascadeIconProps) {
  return <ActionSwapIcon {...props} animation="cascade" />;
}
