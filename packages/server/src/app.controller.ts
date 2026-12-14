import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service.js';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('api/health')
  getHealth(): { ok: boolean; instance?: string } {
    const instance = process.env.MORSE_INSTANCE?.trim();
    return instance ? { ok: true, instance } : { ok: true };
  }
}
