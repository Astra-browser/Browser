# Accessibility results

## Tested

- Installed Astra passed the 17-assertion keyboard probe, including F6 focus, a visibly drawn ring, Ctrl+L focus and reopen-closed-tab behavior.
- The standalone prototype's sampled icon controls and tab buttons had names and measured at least 24 × 24 CSS px. Its sidebar supports labelled keyboard resizing. The content viewport at 358 px had no document-wide horizontal overflow with sidebar collapsed.
- Menu Escape and Library Escape returned focus to their invokers in the validated workflows. The palette accepted the typed query and selected result through Enter. The address showed suggestions and exposed the active suggestion via the combobox's active descendant.
- Reduced motion was verified through the prototype setting by reading the modal's computed animation name.

## Token contrast

Ratios use the WCAG relative-luminance calculation on solid sRGB values from the local tokens.

| Pair | Light | Dark | High contrast |
| --- | ---: | ---: | ---: |
| Primary text on chrome | 12.61:1 | 13.35:1 | 18.88:1 |
| Muted text on chrome | 5.84:1 | 9.04:1 | 16.10:1 |
| Primary text on selected tab | 11.90:1 | 7.82:1 | 15.87:1 |
| Accent selection marker on selected tab | 6.67:1 | 6.80:1 | 10.07:1 |
| Accent on surface | 7.93:1 | 9.91:1 | 11.97:1 |

The selected tab also has an explicit current state and a left marker. Measurements apply to the listed pairs. Full focus visibility, disabled-state presentation, scrollbar contrast, native forced colors, assistive-technology announcements, 200% text scaling and reading order on different devices remain open. [WCAG 2.2](https://www.w3.org/TR/WCAG22/)
