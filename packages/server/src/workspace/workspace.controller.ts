import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Query,
} from '@nestjs/common';
import type { DirectoryListing } from '@morse/protocol';
import {
  InvalidDirectoryPathError,
  UnreadableDirectoryError,
  browseDirectory,
} from './directory-browser.js';

@Controller('api/workspace')
export class WorkspaceController {
  @Get('directories')
  async listDirectories(
    @Query('path') path?: string,
  ): Promise<DirectoryListing> {
    try {
      return await browseDirectory(path, {
        defaultPath: process.cwd(),
      });
    } catch (error) {
      if (error instanceof InvalidDirectoryPathError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof UnreadableDirectoryError) {
        throw new NotFoundException(error.message);
      }
      throw error;
    }
  }
}
