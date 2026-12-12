export const CATEGORY_VALUES = ['展陈', '标识', '装置', '商业空间', '包装'] as const;

export type CategoryValue = (typeof CATEGORY_VALUES)[number];

export const CATEGORY_LABELS: Record<CategoryValue, string> = {
  展陈: 'Exhibition',
  标识: 'Wayfinding',
  装置: 'Installation',
  商业空间: 'Commercial',
  包装: 'Packaging',
};

export const CATEGORIES = CATEGORY_VALUES.map((value) => ({ value, label: CATEGORY_LABELS[value] }));
