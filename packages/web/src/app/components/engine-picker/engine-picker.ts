import { Component, input, output } from '@angular/core';
import type { EngineInfo } from '@morse/protocol';

@Component({
  selector: 'app-engine-picker',
  standalone: true,
  templateUrl: './engine-picker.html',
  styleUrl: './engine-picker.css',
})
export class EnginePicker {
  readonly engines = input.required<EngineInfo[]>();
  readonly selectedEngineId = input<string | null>(null);
  readonly loading = input<boolean>(false);

  readonly selectEngine = output<string>();
}
